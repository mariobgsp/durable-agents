import { discordUsersPath } from "../../core/src/paths.ts";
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
 * The allowlist. One owner, any number of members, and a bounded pending list.
 *
 * The logic lives in core's bot-shared allowlist; this module keeps the Discord names.
 */
export type DiscordUserRole = AllowlistRole;

export type DiscordUserRecord = AllowlistUser;

export type DiscordPendingUser = AllowlistPending;

export type DiscordUsers = {
  owner: string | null;
  users: DiscordUserRecord[];
  pending: DiscordPendingUser[];
};

export async function loadDiscordUsers(): Promise<DiscordUsers> {
  return loadAllowlist(discordUsersPath);
}

export async function saveDiscordUsers(users: DiscordUsers): Promise<void> {
  await saveAllowlist(discordUsersPath, users);
}

export function discordRoleOf(users: DiscordUsers, id: string): DiscordUserRole | undefined {
  return allowRoleOf(users, id);
}

export function isDiscordAllowed(users: DiscordUsers, id: string): boolean {
  return allowIsAllowed(users, id);
}

export async function setDiscordOwner(users: DiscordUsers, id: string, username?: string): Promise<DiscordUsers> {
  return allowSetOwner(users, discordUsersPath, id, username);
}

export async function addDiscordUser(
  users: DiscordUsers,
  id: string,
  username?: string,
  addedBy?: string,
): Promise<DiscordUsers> {
  return allowAddUser(users, discordUsersPath, id, username, addedBy);
}

export async function removeDiscordUser(users: DiscordUsers, id: string): Promise<DiscordUsers> {
  return allowRemoveUser(users, discordUsersPath, id);
}

export async function noteDiscordPending(
  users: DiscordUsers,
  id: string,
  username?: string,
  lastText?: string,
): Promise<DiscordUsers> {
  return allowNotePending(users, discordUsersPath, id, username, lastText);
}

export async function approveDiscordPending(users: DiscordUsers, id: string, addedBy?: string): Promise<DiscordUsers> {
  return allowApprovePending(users, discordUsersPath, id, addedBy);
}

export async function denyDiscordPending(users: DiscordUsers, id: string): Promise<DiscordUsers> {
  return allowDenyPending(users, discordUsersPath, id);
}
