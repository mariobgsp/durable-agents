import type { RoomMode } from "./rooms.ts";

export type RoomTargets = { targets: string[]; mentioned: string[]; reason: string };

const mentionCache = new Map<string, RegExp>();

function mentionPattern(id: string): RegExp {
  // Compiled once per id: mentionsIn runs per message and per agent answer, and
  // recompiling the same pattern each time is pure redundant parsing. The regex
  // for an id is deterministic, so the cached pattern matches exactly the same.
  // Ids are room-member slugs in practice, so the map stays tiny.
  let pattern = mentionCache.get(id);
  if (!pattern) {
    pattern = new RegExp("@" + id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![a-z0-9-])", "i");
    mentionCache.set(id, pattern);
  }
  return pattern;
}

/** Every member mentioned with @id in the text. */
export function mentionsIn(text: string, members: readonly string[]): string[] {
  // Every pattern starts with a literal @, so text without one cannot mention anyone.
  if (!text.includes("@") || members.length === 0) return [];
  return members.filter((member) => mentionPattern(member).test(text));
}

/**
 * Who answers one message. A pure function: no network, model or file access.
 *
 * - `@member` always wins, in any mode.
 * - `moderator`: one designated member (falls back to the first member).
 * - `nyahut`: phase 3 still means "every member answers in order"; phase 4 replaces it with
 *   per-agent responsibility judging (SOUL.md) plus an overseeing round.
 * - `silent`: nobody answers until called.
 */
export function planTargets(mode: RoomMode, moderator: string | undefined, text: string, members: readonly string[]): RoomTargets {
  const mentioned = mentionsIn(text, members);
  if (mentioned.length > 0) return { targets: mentioned, mentioned, reason: "called with @" };

  if (mode === "silent") return { targets: [], mentioned, reason: "mode silent" };

  if (mode === "moderator") {
    const chosen = moderator && members.includes(moderator) ? moderator : members[0];
    return { targets: chosen ? [chosen] : [], mentioned, reason: "group moderator" };
  }

  return { targets: [...members], mentioned, reason: "mode nyahut" };
}
