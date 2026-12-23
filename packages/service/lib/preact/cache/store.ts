export interface CacheEntry {
  key: string;
  version: string;
  path?: string;
  tags: readonly string[];
  value: string;
  created: number;
  invalidated?: number;
}

export interface Snapshot {
  generation: number;
  entries: CacheEntry[];
}

// A store must serialize each update and atomically publish its result.
export interface CacheStore {
  read(): Promise<Snapshot>;
  update(change: (state: Snapshot) => void): Promise<void>;
}

export function memoryStore(): CacheStore {
  let state: Snapshot = { generation: 0, entries: [] };
  return {
    async read() {
      return state;
    },
    async update(change) {
      const next = { generation: state.generation, entries: state.entries.map((entry) => ({ ...entry })) };
      change(next);
      state = next;
    },
  };
}
