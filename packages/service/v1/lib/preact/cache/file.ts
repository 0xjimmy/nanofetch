import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CacheStore, Snapshot } from "./store";

const pending = new Map<string, Promise<void>>();

// One Bun process owns each file. Rename keeps a reader on a complete snapshot.
export function fileStore(filename: string): CacheStore {
  const path = resolve(filename);
  async function read(): Promise<Snapshot> {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { generation: 0, entries: [] };
    }
  }
  return {
    read,
    async update(change) {
      const previous = pending.get(path);
      const job = (async () => {
        await previous?.catch(() => {});
        const state = await read();
        change(state);
        const temp = path + "." + crypto.randomUUID();
        try {
          await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
          await rename(temp, path);
        } finally {
          await rm(temp, { force: true });
        }
      })();
      pending.set(path, job);
      try {
        await job;
      } finally {
        if (pending.get(path) === job) pending.delete(path);
      }
    },
  };
}
