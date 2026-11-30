import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { readJsonFile } from "./store-utils.ts";

/**
 * Atomic JSON write (tmp + rename, owner-only) for the bot stores.
 *
 * Deliberately not the core store-utils writer: bot stores hold tokens, so the original 0600/0700
 * modes and trailing newline are preserved exactly.
 */
export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + ".tmp";
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/** One writer per file: concurrent mutators coalesce into a single write. */
export function createSaveQueue(): {
  schedule(task: () => Promise<void>): Promise<void>;
  flush(): Promise<void>;
} {
  let writing: Promise<void> = Promise.resolve();
  let scheduled = false;
  return {
    schedule(task: () => Promise<void>): Promise<void> {
      if (!scheduled) {
        scheduled = true;
        writing = writing
          .then(async () => {
            scheduled = false;
            await task();
          })
          .catch(() => undefined);
      }
      return writing;
    },
    /** Wait for every scheduled write to land. */
    flush(): Promise<void> {
      return writing;
    },
  };
}

/** Registry labels are lower-case letters, digits and dashes (max 32) on both transports. */
export function validBotLabel(label: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(label);
}

/** Mask a secret; head/min-length stay parameters because the transports mask differently. */
export function maskSecret(token: string, head: number, minLength: number): string {
  if (token.length <= minLength) return "***";
  return token.slice(0, head) + "…" + token.slice(-4);
}

/** Attachment file names come from remote input: strip directories, control characters and length. */
export function safeAttachmentName(value: string, max = 120): string {
  return basename(value).replace(/[\r\n\u0000]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) || "file";
}

/** The allowlist both transports share: one owner, members by platform id, bounded pending list. */
export type AllowlistRole = "owner" | "user";

export type AllowlistUser = {
  id: string;
  username?: string;
  role: AllowlistRole;
  addedAt: number;
  addedBy?: string;
};

export type AllowlistPending = {
  id: string;
  username?: string;
  firstSeenAt: number;
  lastText?: string;
};

export type Allowlist = {
  owner: string | null;
  users: AllowlistUser[];
  pending: AllowlistPending[];
};

const ALLOW_PENDING_LIMIT = 50;

export function normalizeAllowlist(parsed: Partial<Allowlist>): Allowlist {
  return {
    owner: typeof parsed.owner === "string" ? parsed.owner : null,
    users: Array.isArray(parsed.users)
      ? parsed.users.filter(
          (user): user is AllowlistUser =>
            Boolean(user) && typeof user.id === "string" && (user.role === "owner" || user.role === "user"),
        )
      : [],
    pending: Array.isArray(parsed.pending)
      ? parsed.pending.filter(
          (user): user is AllowlistPending =>
            Boolean(user) && typeof user.id === "string",
        )
      : [],
  };
}

export async function loadAllowlist(path: string): Promise<Allowlist> {
  const parsed = await readJsonFile(path, undefined);
  if (!parsed || typeof parsed !== "object") return { owner: null, users: [], pending: [] };
  return normalizeAllowlist(parsed as Partial<Allowlist>);
}

export async function saveAllowlist(path: string, users: Allowlist): Promise<void> {
  await atomicWriteJson(path, users);
}

export function allowRoleOf(users: Allowlist, id: string): AllowlistRole | undefined {
  if (users.owner === id) return "owner";
  // Plain loop: the ingress path calls this per message, and .find() allocates a
  // closure per call. Returns the first match, exactly like the previous .find().
  const members = users.users;
  for (let i = 0; i < members.length; i++) {
    const member = members[i];
    if (member !== undefined && member.id === id) return member.role;
  }
  return undefined;
}

export function allowIsAllowed(users: Allowlist, id: string): boolean {
  return allowRoleOf(users, id) !== undefined;
}

export async function allowSetOwner(
  users: Allowlist,
  path: string,
  id: string,
  username?: string,
): Promise<Allowlist> {
  const next: Allowlist = {
    ...users,
    owner: id,
    pending: users.pending.filter((user) => user.id !== id),
    users: users.users.filter((user) => user.id !== id),
  };
  next.users.unshift({ id, ...(username ? { username } : {}), role: "owner", addedAt: Date.now() });
  await saveAllowlist(path, next);
  return next;
}

export async function allowAddUser(
  users: Allowlist,
  path: string,
  id: string,
  username?: string,
  addedBy?: string,
): Promise<Allowlist> {
  if (allowIsAllowed(users, id)) return users;
  const next: Allowlist = {
    ...users,
    pending: users.pending.filter((user) => user.id !== id),
    users: users.users.filter((user) => user.id !== id),
  };
  next.users.push({
    id,
    ...(username ? { username } : {}),
    role: "user",
    addedAt: Date.now(),
    ...(addedBy ? { addedBy } : {}),
  });
  await saveAllowlist(path, next);
  return next;
}

export async function allowRemoveUser(users: Allowlist, path: string, id: string): Promise<Allowlist> {
  if (users.owner === id) throw new Error("the owner cannot be removed; transfer ownership first");
  const next: Allowlist = { ...users, users: users.users.filter((user) => user.id !== id) };
  await saveAllowlist(path, next);
  return next;
}

export async function allowNotePending(
  users: Allowlist,
  path: string,
  id: string,
  username?: string,
  lastText?: string,
): Promise<Allowlist> {
  if (allowIsAllowed(users, id)) return users;
  const existing = users.pending.find((user) => user.id === id);
  const pending = existing
    ? users.pending.map((user) =>
        user.id === id ? { ...user, ...(username ? { username } : {}), ...(lastText ? { lastText } : {}) } : user,
      )
    : [...users.pending, { id, ...(username ? { username } : {}), firstSeenAt: Date.now(), ...(lastText ? { lastText } : {}) }];
  const next: Allowlist = { ...users, pending: pending.slice(-ALLOW_PENDING_LIMIT) };
  await saveAllowlist(path, next);
  return next;
}

export async function allowApprovePending(
  users: Allowlist,
  path: string,
  id: string,
  addedBy?: string,
): Promise<Allowlist> {
  const entry = users.pending.find((user) => user.id === id);
  return allowAddUser(users, path, id, entry?.username, addedBy);
}

export async function allowDenyPending(users: Allowlist, path: string, id: string): Promise<Allowlist> {
  const next: Allowlist = { ...users, pending: users.pending.filter((user) => user.id !== id) };
  await saveAllowlist(path, next);
  return next;
}
