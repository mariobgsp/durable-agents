import type { AgentRecord } from "./agents.ts";
import type { SessionRecord } from "./sessions.ts";

/**
 * Who owns which conversation, and which agent is working right now.
 *
 * A direct thread, a purpose thread and a group member conversation all belong to one agent. Keeping that
 * mapping in one place is what lets the mesh tool and the fleet view agree about status; two copies would
 * eventually disagree about a member conversation or a renamed thread.
 */
export type OwnedThread = {
  conversationId: string;
  agentId: string;
  /** The thread the owner sees in the sidebar. A group member conversation uses the room's title. */
  sessionId: string;
  title: string;
  purpose?: "inbox" | "delegate" | "schedule";
  updatedAt: number;
};

/** Every owned conversation, optionally including soft-deleted ones (usage wants them; the roster does not). */
export function ownedThreads(records: readonly SessionRecord[], includeDeleted = false): OwnedThread[] {
  const out: OwnedThread[] = [];
  for (const record of records) {
    if (!includeDeleted && record.deletedAt) continue;
    if (record.agent) {
      out.push({
        conversationId: String(record.id),
        agentId: record.agent,
        sessionId: String(record.id),
        title: record.title,
        ...(record.purpose ? { purpose: record.purpose } : {}),
        updatedAt: record.updatedAt,
      });
    }
    for (const [agentId, memberId] of Object.entries(record.room?.conversations ?? {})) {
      out.push({
        conversationId: String(memberId),
        agentId,
        sessionId: String(record.id),
        title: record.title,
        updatedAt: record.updatedAt,
      });
    }
  }
  return out;
}

export type AgentActivity = {
  status: "working" | "idle" | "disabled";
  since: number | null;
  active: OwnedThread[];
  current: OwnedThread | null;
  /** How many threads this agent owns, which the fleet shows without materialising them. */
  count: number;
};

/** Threads grouped by owning agent: a roster of N agents then costs one pass, not N. */
export function threadsByAgent(threads: readonly OwnedThread[]): Map<string, OwnedThread[]> {
  const grouped = new Map<string, OwnedThread[]>();
  for (const thread of threads) {
    const list = grouped.get(thread.agentId);
    if (list) list.push(thread);
    else grouped.set(thread.agentId, [thread]);
  }
  return grouped;
}

/** Resolve one agent's activity from the threads already grouped for it. */
export function activityOf(
  agent: AgentRecord,
  mine: readonly OwnedThread[],
  activeIds: readonly string[],
  startedAt: (id: string) => number | undefined,
): AgentActivity {
  const activeSet = new Set(activeIds);
  const active = mine.filter((thread) => activeSet.has(thread.conversationId));
  let since: number | null = null;
  let current: OwnedThread | null = null;
  for (const thread of active) {
    const at = startedAt(thread.conversationId);
    if (typeof at === "number" && (since === null || at < since)) since = at;
    if (current === null || thread.updatedAt > current.updatedAt) current = thread;
  }
  return {
    status: agent.enabled === false ? "disabled" : active.length > 0 ? "working" : "idle",
    since,
    active,
    current,
    count: mine.length,
  };
}
