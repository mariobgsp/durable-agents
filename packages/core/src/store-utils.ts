import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Shared scaffolding for the JSON-file stores (sessions, schedules, learnings, agents).
 *
 * Every store had its own copy of the same three things: a promise queue that serialises
 * read-modify-write cycles, a listener set that notifies readers after a save, and an atomic
 * file write (mkdir + unique temp file + rename, so two writers never share one temp path).
 * One copy, same behaviour.
 */

/** Serialise async work so two parallel writes cannot overwrite each other. */
export function createSerializer(): <T>(work: () => Promise<T>) => Promise<T> {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
}

/** One serialiser per key (used for per-agent memory writes, so the fleet stays parallel). */
export function createKeyedSerializer(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  const pending = new Map<string, Promise<void>>();
  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = pending.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    pending.set(key, settled);
    void settled.then(() => {
      if (pending.get(key) === settled) pending.delete(key);
    });
    return next;
  };
}

/** Listener set that only notifies; readers recompute their snapshot from the files. */
export function createListeners(): {
  subscribe: (listener: () => void) => () => void;
  emit: () => void;
} {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (): void => {
      for (const listener of listeners) {
        try {
          listener();
        } catch {
          /* A broken listener must not fail a save. */
        }
      }
    },
  };
}

/** Read a JSON file, returning the fallback when it is missing or unparsable. */
export async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Write JSON atomically: one temp name per write, so concurrent writers cannot share it. */
export async function writeJsonFileAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, path);
}

/** Read a text file, returning the fallback when it is missing. */
export async function readTextFile(path: string, fallback = ""): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return fallback;
  }
}

/** Write text atomically, with the same per-write temp name as the JSON writer. */
export async function writeTextFileAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, path);
}
