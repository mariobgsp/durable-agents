import { discordUsersPath } from "../../core/src/paths.ts";
import type { AllowlistPending, AllowlistRole, AllowlistUser } from "../../core/src/bot-shared.ts";
import { createAllowlist } from "../../telegram/src/allowlist.ts";

/**
 * The allowlist. One owner, any number of members, a bounded pending list.
 *
 * The rules live in core's bot-shared allowlist and the file binding in the shared allowlist factory;
 * this module keeps the Discord names.
 */
export type DiscordUserRole = AllowlistRole;

export type DiscordUserRecord = AllowlistUser;

export type DiscordPendingUser = AllowlistPending;

export type DiscordUsers = {
  owner: string | null;
  users: DiscordUserRecord[];
  pending: DiscordPendingUser[];
};

const allowlist = createAllowlist(discordUsersPath);

export const loadDiscordUsers = allowlist.load;

export const saveDiscordUsers = allowlist.save;

export const discordRoleOf = allowlist.roleOf;

export const isDiscordAllowed = allowlist.isAllowed;

export const setDiscordOwner = allowlist.setOwner;

export const addDiscordUser = allowlist.addUser;

export const removeDiscordUser = allowlist.removeUser;

export const noteDiscordPending = allowlist.notePending;

export const approveDiscordPending = allowlist.approvePending;

export const denyDiscordPending = allowlist.denyPending;
