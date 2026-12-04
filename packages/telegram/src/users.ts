import { telegramUsersPath } from "../../core/src/paths.ts";
import type { AllowlistPending, AllowlistRole, AllowlistUser } from "../../core/src/bot-shared.ts";
import { createAllowlist } from "./allowlist.ts";

/**
 * The allowlist. One owner, any number of members, and a bounded pending list for people who wrote
 * to a bot before the owner approved them. The owner is global across bots; a member is recognised
 * by Telegram id, because usernames change.
 *
 * The rules live in core's bot-shared allowlist and the file binding in the shared allowlist factory;
 * this module keeps the Telegram names.
 */
export type UserRole = AllowlistRole;

export type UserRecord = AllowlistUser;

export type PendingUser = AllowlistPending;

export type Users = {
  owner: string | null;
  users: UserRecord[];
  pending: PendingUser[];
};

const allowlist = createAllowlist(telegramUsersPath);

export const loadUsers = allowlist.load;

export const saveUsers = allowlist.save;

export const roleOf = allowlist.roleOf;

export const isAllowed = allowlist.isAllowed;

export const setOwner = allowlist.setOwner;

export const addUser = allowlist.addUser;

export const removeUser = allowlist.removeUser;

export const notePending = allowlist.notePending;

export const approvePending = allowlist.approvePending;

export const denyPending = allowlist.denyPending;
