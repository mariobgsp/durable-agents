import { telegramUsersPath } from "../../core/src/paths.ts";
import {
  allowAddUser,
  allowApprovePending,
  allowDenyPending,
  allowIsAllowed,
  allowNotePending,
  allowRemoveUser,
  allowRoleOf,
  allowSetOwner,
  loadAllowlist,
  saveAllowlist,
  type AllowlistPending,
  type AllowlistRole,
  type AllowlistUser,
} from "../../core/src/bot-shared.ts";

/**
 * The allowlist. One owner, any number of members, and a bounded pending list for people who wrote
 * to a bot before the owner approved them. The owner is global across bots; a member is recognised
 * by Telegram id, because usernames change.
 *
 * The logic lives in core's bot-shared allowlist; this module keeps the Telegram names.
 */
export type UserRole = AllowlistRole;

export type UserRecord = AllowlistUser;

export type PendingUser = AllowlistPending;

export type Users = {
  owner: string | null;
  users: UserRecord[];
  pending: PendingUser[];
};

export async function loadUsers(): Promise<Users> {
  return loadAllowlist(telegramUsersPath);
}

export async function saveUsers(users: Users): Promise<void> {
  await saveAllowlist(telegramUsersPath, users);
}

export function roleOf(users: Users, id: string): UserRole | undefined {
  return allowRoleOf(users, id);
}

export function isAllowed(users: Users, id: string): boolean {
  return allowIsAllowed(users, id);
}

export async function setOwner(users: Users, id: string, username?: string): Promise<Users> {
  return allowSetOwner(users, telegramUsersPath, id, username);
}

export async function addUser(users: Users, id: string, username?: string, addedBy?: string): Promise<Users> {
  return allowAddUser(users, telegramUsersPath, id, username, addedBy);
}

export async function removeUser(users: Users, id: string): Promise<Users> {
  return allowRemoveUser(users, telegramUsersPath, id);
}

export async function notePending(users: Users, id: string, username?: string, lastText?: string): Promise<Users> {
  return allowNotePending(users, telegramUsersPath, id, username, lastText);
}

export async function approvePending(users: Users, id: string, addedBy?: string): Promise<Users> {
  return allowApprovePending(users, telegramUsersPath, id, addedBy);
}

export async function denyPending(users: Users, id: string): Promise<Users> {
  return allowDenyPending(users, telegramUsersPath, id);
}
