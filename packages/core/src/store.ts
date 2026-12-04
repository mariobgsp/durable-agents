import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { log } from "./logger.ts";
import { dbPath } from "./paths.ts";

/**
 * Durable state, held in memory and written as rows.
 *
 * Each JSON store used to re-read and re-parse its whole file on every access, so reading one thread
 * cost more as the owner accumulated more of them. A store loads its rows once, answers reads from
 * the map, and writes one row per change: the same work for a home with ten threads as with ten
 * thousand.
 *
 * Derived views follow the mutation counter rather than the clock: a list that sorts or filters
 * rebuilds only when something was written, so a read on a quiet home allocates nothing.
 */

const nodeRequire = createRequire(import.meta.url);
type SqliteModule = typeof import("node:sqlite");

export type StateStore<T> = {
  readonly name: string;
  /** Monotonic mutation counter. Derived views cache against it instead of rebuilding per read. */
  version(): number;
  /** Every row, in load order. Live objects: replace them, do not mutate them. */
  all(): readonly T[];
  get(id: string): T | undefined;
  put(value: T): T;
  putMany(values: readonly T[]): void;
  /**
   * Change one row. The current value is undefined when the id is unknown, which is how a caller that
   * upserts (a room record created alongside its conversation) keeps working; returning undefined
   * writes nothing.
   */
  update(id: string, change: (current: T | undefined) => T | undefined): T | undefined;
  remove(id: string): boolean;
  removeMany(ids: readonly string[]): number;
  removeWhere(match: (value: T) => boolean): number;
  meta(key: string): number | undefined;
  setMeta(key: string, value: number): void;
  subscribe(listener: () => void): () => void;
};

export type StoreOptions<T> = {
  /** Row family name, also the table key: never change it for an existing store. */
  name: string;
  id(value: T): string;
  /** Legacy rows to adopt when the store has none yet: the old JSON file, read once. */
  import?(): readonly T[] | undefined;
};

let connection: DatabaseSync | undefined;

function database(): DatabaseSync {
  if (connection) return connection;
  // Loaded through require() so a command that never touches state does not pay for the module or
  // its experimental warning: a diagnostic run must not open a database to answer.
  const { DatabaseSync } = nodeRequire("node:sqlite") as SqliteModule;
  const handle = new DatabaseSync(dbPath);
  handle.exec("PRAGMA busy_timeout = 5000");
  handle.exec("PRAGMA synchronous = NORMAL");
  handle.exec(
    "CREATE TABLE IF NOT EXISTS state_rows (store TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (store, id))",
  );
  handle.exec(
    "CREATE TABLE IF NOT EXISTS state_meta (store TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (store, key))",
  );
  connection = handle;
  return handle;
}

/** Bytes held per store, so a storage report counts rows instead of the files they replaced. */
export function storeSizes(): Map<string, number> {
  const sizes = new Map<string, number>();
  const rows = database()
    .prepare("SELECT store, SUM(LENGTH(value)) AS bytes FROM state_rows GROUP BY store")
    .all() as { store: string; bytes: number }[];
  for (const row of rows) sizes.set(row.store, Number(row.bytes));
  return sizes;
}

export function openStore<T>(options: StoreOptions<T>): StateStore<T> {
  const { name } = options;
  const rows = new Map<string, T>();
  const listeners = new Set<() => void>();
  let loaded = false;
  let mutations = 0;
  let upsert: ReturnType<DatabaseSync["prepare"]> | undefined;

  const notify = (): void => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        log.warn("store.listener_failed", { store: name, error: String(error) });
      }
    }
  };

  const statement = (): ReturnType<DatabaseSync["prepare"]> => {
    upsert ??= database().prepare(
      "INSERT INTO state_rows (store, id, value) VALUES (?, ?, ?) ON CONFLICT(store, id) DO UPDATE SET value = excluded.value",
    );
    return upsert;
  };

  const load = (): void => {
    if (loaded) return;
    loaded = true;
    const started = Date.now();
    const handle = database();
    for (const row of handle.prepare("SELECT id, value FROM state_rows WHERE store = ?").all(name) as {
      id: string;
      value: string;
    }[]) {
      rows.set(row.id, JSON.parse(row.value) as T);
    }
    const adopted = rows.size === 0 ? (options.import?.() ?? []) : [];
    if (adopted.length > 0) {
      const write = statement();
      handle.exec("BEGIN IMMEDIATE");
      try {
        for (const value of adopted) {
          const key = options.id(value);
          rows.set(key, value);
          write.run(name, key, JSON.stringify(value));
        }
        handle.exec("COMMIT");
      } catch (error) {
        handle.exec("ROLLBACK");
        throw error;
      }
      mutations += 1;
    }
    log.debug("store.load", { store: name, rows: rows.size, adopted: adopted.length, ms: Date.now() - started });
  };

  const store: StateStore<T> = {
    name,
    version() {
      return mutations;
    },
    all() {
      load();
      return [...rows.values()];
    },
    get(id) {
      load();
      return rows.get(id);
    },
    put(value) {
      load();
      const key = options.id(value);
      statement().run(name, key, JSON.stringify(value));
      rows.set(key, value);
      mutations += 1;
      notify();
      return value;
    },
    putMany(values) {
      if (values.length === 0) return;
      load();
      const handle = database();
      const write = statement();
      handle.exec("BEGIN IMMEDIATE");
      try {
        for (const value of values) {
          const key = options.id(value);
          write.run(name, key, JSON.stringify(value));
          rows.set(key, value);
        }
        handle.exec("COMMIT");
      } catch (error) {
        handle.exec("ROLLBACK");
        throw error;
      }
      mutations += 1;
      notify();
    },
    update(id, change) {
      load();
      const next = change(rows.get(id));
      if (next === undefined) return undefined;
      return store.put(next);
    },
    remove(id) {
      load();
      if (!rows.delete(id)) return false;
      database().prepare("DELETE FROM state_rows WHERE store = ? AND id = ?").run(name, id);
      mutations += 1;
      notify();
      return true;
    },
    removeMany(ids) {
      load();
      const present = ids.filter((id) => rows.has(id));
      if (present.length === 0) return 0;
      const handle = database();
      const drop = handle.prepare("DELETE FROM state_rows WHERE store = ? AND id = ?");
      handle.exec("BEGIN IMMEDIATE");
      try {
        for (const id of present) {
          rows.delete(id);
          drop.run(name, id);
        }
        handle.exec("COMMIT");
      } catch (error) {
        handle.exec("ROLLBACK");
        throw error;
      }
      mutations += 1;
      notify();
      return present.length;
    },
    removeWhere(match) {
      load();
      const doomed = [...rows.entries()].filter(([, value]) => match(value)).map(([id]) => id);
      return store.removeMany(doomed);
    },
    meta(key) {
      const row = database().prepare("SELECT value FROM state_meta WHERE store = ? AND key = ?").get(name, key) as
        | { value: string }
        | undefined;
      return row === undefined ? undefined : Number(row.value);
    },
    setMeta(key, value) {
      database()
        .prepare(
          "INSERT INTO state_meta (store, key, value) VALUES (?, ?, ?) ON CONFLICT(store, key) DO UPDATE SET value = excluded.value",
        )
        .run(name, key, String(value));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return store;
}
