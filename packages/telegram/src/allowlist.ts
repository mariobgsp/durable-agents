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
  type Allowlist,
} from "../../core/src/bot-shared.ts";

/**
 * One allowlist, one file per transport.
 *
 * The rules live in core (one owner, members by id, a bounded pending list); this binds them to a path so a
 * transport keeps only its own vocabulary on top.
 */
export function createAllowlist(path: string) {
  return {
    load: (): Promise<Allowlist> => loadAllowlist(path),
    save: (users: Allowlist): Promise<void> => saveAllowlist(path, users),
    roleOf: (users: Allowlist, id: string) => allowRoleOf(users, id),
    isAllowed: (users: Allowlist, id: string): boolean => allowIsAllowed(users, id),
    setOwner: (users: Allowlist, id: string, username?: string) => allowSetOwner(users, path, id, username),
    addUser: (users: Allowlist, id: string, username?: string, addedBy?: string) => allowAddUser(users, path, id, username, addedBy),
    removeUser: (users: Allowlist, id: string) => allowRemoveUser(users, path, id),
    notePending: (users: Allowlist, id: string, username?: string, lastText?: string) =>
      allowNotePending(users, path, id, username, lastText),
    approvePending: (users: Allowlist, id: string, addedBy?: string) => allowApprovePending(users, path, id, addedBy),
    denyPending: (users: Allowlist, id: string) => allowDenyPending(users, path, id),
  };
}
