import type { R2Bucket } from "@cloudflare/workers-types";
import type { CacheBlob } from "./interface.ts";

export class R2BlobStore {
  private readonly bucket: R2Bucket;

  constructor(bucket: R2Bucket) {
    this.bucket = bucket;
  }

  async putJson(key: string, value: unknown): Promise<void> {
    await this.bucket.put(key, JSON.stringify(value), { httpMetadata: { contentType: "application/json" } });
  }

  async getText(key: string): Promise<string | null> {
    const result = await this.bucket.get(key);
    return result ? result.text() : null;
  }

  async putBlob(key: string, blob: CacheBlob): Promise<void> {
    await this.bucket.put(key, blob);
  }

  async getBlob(key: string): Promise<Uint8Array | null> {
    const result = await this.bucket.get(key);
    return result ? new Uint8Array(await result.arrayBuffer()) : null;
  }

  async remove(key: string): Promise<void> {
    await this.bucket.delete(key);
  }

  async checkReady(): Promise<boolean> {
    await this.bucket.list({ limit: 1 });
    return true;
  }
}
