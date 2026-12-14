import { describe, expect, it, vi } from "vitest";
import { KvSourceObjectStorage } from "./kv-source-object-storage.js";

function createNamespace() {
  const values = new Map<string, string | ArrayBuffer>();
  const namespace = {
    put: vi.fn(async (key: string, value: string | ArrayBuffer | ArrayBufferView) => {
      if (typeof value === "string") {
        values.set(key, value);
        return;
      }
      const bytes =
        value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      values.set(key, bytes.slice().buffer);
    }),
    get: vi.fn(async (key: string, options?: "text" | "arrayBuffer" | { type: "text" | "arrayBuffer"; cacheTtl?: number }) => {
      const type = typeof options === "string" ? options : options?.type;
      const value = values.get(key);
      if (value === undefined) return null;
      if (type === "text") {
        return typeof value === "string" ? value : new TextDecoder().decode(value);
      }
      if (type === "arrayBuffer") {
        return typeof value === "string"
          ? new TextEncoder().encode(value).buffer
          : value.slice(0);
      }
      return typeof value === "string" ? value : new TextDecoder().decode(value);
    }),
    delete: vi.fn(async (key: string) => {
      values.delete(key);
    })
  };
  return { namespace: namespace as unknown as KVNamespace, values };
}

describe("KvSourceObjectStorage", () => {
  it("stores and restores chunked private objects with content type", async () => {
    const { namespace } = createNamespace();
    const storage = new KvSourceObjectStorage(namespace, 4);
    const key = "private/sources/source-1/source.txt";

    await expect(
      storage.putObject({
        key,
        bytes: new TextEncoder().encode("hello world"),
        contentType: "text/plain;charset=utf-8"
      })
    ).resolves.toEqual({ key, sizeBytes: 11 });

    await expect(storage.headObject(key)).resolves.toEqual({
      exists: true,
      contentType: "text/plain;charset=utf-8",
      sizeBytes: 11
    });

    const restored = await storage.getObject(key);
    expect(new TextDecoder().decode(restored.bytes)).toBe("hello world");
    expect(restored.sizeBytes).toBe(11);
    expect(restored).not.toHaveProperty("publicUrl");
    expect(restored).not.toHaveProperty("signedUrl");

    await expect(storage.deleteObject(key)).resolves.toEqual({ deleted: true });
    await expect(storage.headObject(key)).resolves.toEqual({ exists: false });
  });

  it("reports missing objects explicitly", async () => {
    const { namespace } = createNamespace();
    const storage = new KvSourceObjectStorage(namespace, 4);

    await expect(storage.headObject("missing")).resolves.toEqual({ exists: false });
    await expect(storage.getObject("missing")).rejects.toThrow("Source object not found");
    await expect(storage.deleteObject("missing")).resolves.toEqual({ deleted: true });
  });

  it("rejects a chunk size above the KV value limit", () => {
    const { namespace } = createNamespace();
    expect(() => new KvSourceObjectStorage(namespace, 26 * 1024 * 1024)).toThrow(
      "between 1 byte and 25 MiB"
    );
  });
});
