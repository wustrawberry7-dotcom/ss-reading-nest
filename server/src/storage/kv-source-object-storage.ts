import {
  SourceObjectNotFoundError,
  sourceBytesToArrayBuffer,
  type SourceObjectStorage
} from "./source-object-storage.js";

const DEFAULT_CHUNK_SIZE_BYTES = 8 * 1024 * 1024;
const MAX_KV_VALUE_SIZE_BYTES = 25 * 1024 * 1024;
const MAX_SOURCE_OBJECT_SIZE_BYTES = 50 * 1024 * 1024;

interface StoredObjectMetadata {
  version: 1;
  sizeBytes: number;
  chunkCount: number;
  chunkSizeBytes: number;
  contentType?: string;
}

export class KvSourceObjectStorage implements SourceObjectStorage {
  constructor(
    private readonly namespace: KVNamespace,
    private readonly chunkSizeBytes = DEFAULT_CHUNK_SIZE_BYTES
  ) {
    if (
      !Number.isSafeInteger(chunkSizeBytes) ||
      chunkSizeBytes < 1 ||
      chunkSizeBytes > MAX_KV_VALUE_SIZE_BYTES
    ) {
      throw new Error("KV source chunk size must be between 1 byte and 25 MiB");
    }
  }

  async putObject(input: {
    key: string;
    bytes: Uint8Array | ArrayBuffer | Blob;
    contentType?: string;
    metadata?: Record<string, string>;
  }): Promise<{ key: string; sizeBytes: number }> {
    const buffer = await sourceBytesToArrayBuffer(input.bytes);
    if (buffer.byteLength > MAX_SOURCE_OBJECT_SIZE_BYTES) {
      throw new Error("KV source objects cannot exceed 50 MiB");
    }

    const bytes = new Uint8Array(buffer);
    const chunkCount = Math.max(1, Math.ceil(bytes.byteLength / this.chunkSizeBytes));

    // Publish metadata after all chunk writes complete in the writer's location.
    // KV remains eventually consistent across regions.
    for (let index = 0; index < chunkCount; index += 1) {
      const start = index * this.chunkSizeBytes;
      const end = Math.min(start + this.chunkSizeBytes, bytes.byteLength);
      await this.namespace.put(this.chunkKey(input.key, index), bytes.slice(start, end));
    }

    const storedMetadata: StoredObjectMetadata = {
      version: 1,
      sizeBytes: bytes.byteLength,
      chunkCount,
      chunkSizeBytes: this.chunkSizeBytes,
      ...(input.contentType ? { contentType: input.contentType } : {})
    };
    await this.namespace.put(this.metadataKey(input.key), JSON.stringify(storedMetadata));

    return { key: input.key, sizeBytes: bytes.byteLength };
  }

  async getObject(key: string): Promise<{
    bytes: ArrayBuffer;
    contentType?: string;
    sizeBytes?: number;
  }> {
    const metadata = await this.readMetadata(key);
    if (!metadata) throw new SourceObjectNotFoundError(key);

    const chunks = await Promise.all(
      Array.from({ length: metadata.chunkCount }, (_, index) =>
        this.namespace.get(this.chunkKey(key, index), { type: "arrayBuffer", cacheTtl: 30 })
      )
    );
    if (chunks.some((chunk) => chunk === null)) {
      throw new SourceObjectNotFoundError(key);
    }

    const output = new Uint8Array(metadata.sizeBytes);
    let offset = 0;
    for (const chunk of chunks) {
      if (!chunk) throw new SourceObjectNotFoundError(key);
      const bytes = new Uint8Array(chunk);
      if (offset + bytes.byteLength > output.byteLength) {
        throw new Error("KV source object contains more bytes than its metadata");
      }
      output.set(bytes, offset);
      offset += bytes.byteLength;
    }
    if (offset !== output.byteLength) {
      throw new Error("KV source object size does not match its metadata");
    }

    return {
      bytes: output.buffer,
      ...(metadata.contentType ? { contentType: metadata.contentType } : {}),
      sizeBytes: metadata.sizeBytes
    };
  }

  async headObject(key: string): Promise<{
    exists: boolean;
    contentType?: string;
    sizeBytes?: number;
  }> {
    const metadata = await this.readMetadata(key);
    if (!metadata) return { exists: false };
    return {
      exists: true,
      ...(metadata.contentType ? { contentType: metadata.contentType } : {}),
      sizeBytes: metadata.sizeBytes
    };
  }

  async deleteObject(key: string): Promise<{ deleted: boolean }> {
    const metadata = await this.readMetadata(key);
    if (metadata) {
      await Promise.all(
        Array.from({ length: metadata.chunkCount }, (_, index) =>
          this.namespace.delete(this.chunkKey(key, index))
        )
      );
    }
    await this.namespace.delete(this.metadataKey(key));
    return { deleted: true };
  }

  private async readMetadata(key: string): Promise<StoredObjectMetadata | null> {
    const raw = await this.namespace.get(this.metadataKey(key), { type: "text", cacheTtl: 30 });
    if (raw === null) return null;

    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error("KV source object metadata is not valid JSON");
    }
    if (!isStoredObjectMetadata(value)) {
      throw new Error("KV source object metadata is invalid");
    }
    return value;
  }

  private metadataKey(key: string): string {
    return `ss-reading-nest:object:${key}:metadata`;
  }

  private chunkKey(key: string, index: number): string {
    return `ss-reading-nest:object:${key}:chunk:${index}`;
  }
}

function isStoredObjectMetadata(value: unknown): value is StoredObjectMetadata {
  if (!value || typeof value !== "object") return false;
  const metadata = value as Partial<StoredObjectMetadata>;
  return (
    metadata.version === 1 &&
    Number.isSafeInteger(metadata.sizeBytes) &&
    (metadata.sizeBytes ?? -1) >= 0 &&
    (metadata.sizeBytes ?? Infinity) <= MAX_SOURCE_OBJECT_SIZE_BYTES &&
    Number.isSafeInteger(metadata.chunkCount) &&
    (metadata.chunkCount ?? 0) >= 1 &&
    Number.isSafeInteger(metadata.chunkSizeBytes) &&
    (metadata.chunkSizeBytes ?? 0) >= 1 &&
    (metadata.chunkSizeBytes ?? Infinity) <= MAX_KV_VALUE_SIZE_BYTES &&
    metadata.chunkCount === Math.max(1, Math.ceil((metadata.sizeBytes ?? 0) / (metadata.chunkSizeBytes ?? 1))) &&
    (metadata.contentType === undefined || typeof metadata.contentType === "string")
  );
}
