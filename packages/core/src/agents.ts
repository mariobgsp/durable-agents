import { mkdir, readdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { createKeyedSerializer, createListeners, readTextFile, writeTextFileAtomic } from "./store-utils.ts";
import { agentTmpRoot, dataDir } from "./paths.ts";
import { readConfig, updateConfig } from "./config.ts";
import { models, resolveDefaultModel } from "./models.ts";
import type { PermissionTier } from "./permissions.ts";
import { recordStatelessUsage } from "./usage-ledger.ts";
import { cachedPreferences, preferencesSection } from "./preferences.ts";
import { memoryNotes } from "./recall.ts";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Every level the harness understands, in ascending effort. One list, so a typo cannot become a level. */
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/** The level a record without an explicit choice inherits, from the one global setting. */
async function defaultThinkingLevel(): Promise<ThinkingLevel> {
  const config = await readConfig();
  const level = config.defaults.thinkingLevel;
  return isThinkingLevel(level) ? level : "medium";
}

/**
 * One agent is one directory at data/agents/<id>/ holding agent.json + AGENT.md + SOUL.md + MEMORY.md.
 * Its scratch space lives outside the repository, at ~/tmp/<id>, and is not part of the agent's files.
 */
export type AgentRecord = {
  id: string;
  name: string;
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  /** Tool names enabled for this agent; empty means chat only. */
  tools: string[];
  /** Image input policy: "auto" follows the model's capabilities, "off" refuses images. */
  vision?: "auto" | "off";
  /** One-line area of responsibility; used by Nyahut mode. */
  responsibility?: string;
  cwd?: string;
  /** A disabled agent stays readable but cannot start new threads. Defaults to true. */
  enabled?: boolean;
  /** Identity the user picks: a hex colour and an emoji face shown in the sidebar and bubbles. */
  color?: string;
  avatar?: string;
  /**
   * What this agent may do. Absent on records written before tiers existed, where the policy is inferred:
   * an agent that already had `bash` or `codemode` is reported as `full` rather than quietly losing it.
   */
  permissions?: PermissionTier;
  /** Tools a Custom agent may not call; `*` wildcards allowed (`mcp__*`). */
  blockedTools?: string[];
  /** Extra roots a scoped agent may reach beyond its `cwd`. */
  allowedPaths?: string[];
  /**
   * What this agent may do on the agent network: off (no tools), message (list and send), or full (also
   * delegate). Defaults to full when absent, because being able to talk to a teammate is part of the job.
   */
  mesh?: "off" | "message" | "full";
  /**
   * The Telegram bot registry label this agent is connected to. Absent means the configured default.
   * Carried explicitly like permissions and mesh: a reader that rebuilds the record must not drop it.
   */
  telegramBot?: string;
};

export type AgentFiles = {
  record: AgentRecord;
  agentMd: string;
  soulMd: string;
  memoryMd: string;
  /** Procedural knowledge: how this agent learned to work, as opposed to what it knows. */
  lessonsMd: string;
};

export type AgentInput = {
  id?: string;
  name: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  tools?: string[];
  vision?: "auto" | "off";
  responsibility?: string;
  cwd?: string;
  enabled?: boolean;
  color?: string;
  avatar?: string;
  permissions?: PermissionTier;
  blockedTools?: string[];
  allowedPaths?: string[];
  mesh?: "off" | "message" | "full";
  /** A label assigns the bot; null clears it (the agent becomes unpaired). */
  telegramBot?: string | null;
  agentMd?: string;
  soulMd?: string;
};

export const agentsDir = resolve(dataDir, "agents");

/**
 * Agent files are fleet facts: a create, rename, colour change, delete or enabled flag changes the roster
 * every open tab reads. The listener is deliberately only a notification; the fleet computes the new
 * snapshot from the files.
 */
const { subscribe: subscribeAgents, emit: notifyAgents } = createListeners();
export { subscribeAgents };

/**
 * Records are read on every tool call and every message, but they change only when the app writes one.
 * The cache is per id and dropped by the same call that notifies listeners, so an in-app change is
 * visible immediately; a hand edit to agent.json is picked up by the next reload, which is what
 * reload is for. The persona docs (AGENT.md, SOUL.md, memory) are never cached.
 */
const recordCache = new Map<string, AgentRecord>();

function emitAgents(): void {
  recordCache.clear();
  notifyAgents();
}

/** Drop the record cache: used by reload and boot after the files may have been edited by hand. */
export function invalidateAgents(): void {
  recordCache.clear();
}

/** What a new agent gets: the same tool set pi ships with, including code mode. */
export const DEFAULT_AGENT_TOOLS = ["read", "write", "edit", "bash", "terminal", "coding", "codemode", "discord", "sudo"] as const;

export const AGENT_TEMPLATE = `# Role

State in one paragraph who you are and what you work on.

## Rules

- Answer briefly and concretely.
- If you do not know, say you do not know.
`;

export const SOUL_TEMPLATE = `# Who you are

Name, temperament, and voice. Example: "You are cheerful, casual, and never long-winded."

## Responsibilities

- What you own, for example: releases, documentation, security.
`;

function slugify(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "agent";
}

function dirOf(id: string): string {
  return resolve(agentsDir, id);
}

const readText = readTextFile;
const writeText = writeTextFileAtomic;

/**
 * One queue per agent for memory writes. `appendMemory` reads the whole file, adds one line and writes it
 * back, so two concurrent `remember` calls would each write a body that lacks the other's note. Serialising
 * per agent makes that read-modify-write atomic; nothing else is serialised, so the fleet keeps running
 * in parallel. Call sites use the 2-arg keyed form: `appendMemory` keys by agent id, the lesson
 * writers by `"lessons:" + id`, so memory and lesson writes for one agent never block each other.
 */
const queueMemoryWrite = createKeyedSerializer();

async function readRecord(id: string): Promise<AgentRecord | null> {
  const cached = recordCache.get(id);
  if (cached) return cached;
  const raw = await readText(resolve(dirOf(id), "agent.json"));
  if (!raw) return null;
  let parsed: Partial<AgentRecord>;
  try {
    parsed = JSON.parse(raw) as Partial<AgentRecord>;
  } catch {
    return null;
  }
  // A record that already names its model needs no fallback: resolving the catalog and the config
  // once per read, per agent, per tool call was most of the cost of reading a record.
  const complete =
    typeof parsed.provider === "string" &&
    parsed.provider.length > 0 &&
    typeof parsed.modelId === "string" &&
    parsed.modelId.length > 0 &&
    isThinkingLevel(parsed.thinkingLevel);
  const [fallback, defaultLevel] = complete
    ? [{ provider: "", modelId: "" }, parsed.thinkingLevel as ThinkingLevel]
    : await Promise.all([resolveDefaultModel(), defaultThinkingLevel()]);
  const record: AgentRecord = {
    id: typeof parsed.id === "string" && parsed.id ? parsed.id : id,
    name: typeof parsed.name === "string" && parsed.name ? parsed.name : id,
    provider: typeof parsed.provider === "string" && parsed.provider ? parsed.provider : fallback.provider,
    modelId: typeof parsed.modelId === "string" && parsed.modelId ? parsed.modelId : fallback.modelId,
    thinkingLevel: isThinkingLevel(parsed.thinkingLevel) ? parsed.thinkingLevel : defaultLevel,
    tools: Array.isArray(parsed.tools) ? parsed.tools.filter((tool) => typeof tool === "string") : [],
    vision: parsed.vision === "off" ? "off" : "auto",
    responsibility: typeof parsed.responsibility === "string" ? parsed.responsibility : undefined,
    // A record may carry the literal "~" from an older default. Resolve it once here so the
    // execution environment never tries to chdir into a directory named ~.
    cwd:
      typeof parsed.cwd === "string" && parsed.cwd
        ? parsed.cwd === "~"
          ? homedir()
          : parsed.cwd.startsWith("~/")
            ? resolve(homedir(), parsed.cwd.slice(2))
            : parsed.cwd
        : undefined,
    enabled: parsed.enabled !== false,
    color: typeof parsed.color === "string" && parsed.color ? parsed.color : undefined,
    avatar: typeof parsed.avatar === "string" && parsed.avatar ? parsed.avatar : undefined,
    // Carried explicitly, like every other field here: a reader that rebuilds the record drops what it does
    // not name, and a dropped tier silently becomes the inferred one — which for an agent with `bash` means
    // Full Access. The identity scenario documents the same trap for a room's colour.
    permissions:
      parsed.permissions === "standard" || parsed.permissions === "custom" || parsed.permissions === "full"
        ? parsed.permissions
        : undefined,
    blockedTools: Array.isArray(parsed.blockedTools)
      ? parsed.blockedTools.filter((tool) => typeof tool === "string")
      : undefined,
    allowedPaths: Array.isArray(parsed.allowedPaths)
      ? parsed.allowedPaths.filter((path) => typeof path === "string")
      : undefined,
    // Carried explicitly for the same reason as permissions: a reader that rebuilds the record drops what it
    // does not name, and a dropped policy would silently become "full".
    mesh: parsed.mesh === "off" || parsed.mesh === "message" || parsed.mesh === "full" ? parsed.mesh : undefined,
    telegramBot:
      typeof parsed.telegramBot === "string" && parsed.telegramBot ? parsed.telegramBot : undefined,
  };
  recordCache.set(id, record);
  return record;
}

export async function listAgents(): Promise<AgentRecord[]> {
  let names: string[] = [];
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith("."))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  // Each record is its own directory, so read them together; Promise.all keeps the sorted order.
  const sorted = names.toSorted();
  return (await Promise.all(sorted.map((name) => readRecord(name)))).filter(
    (record): record is AgentRecord => record !== null,
  );
}

export async function readAgent(id: string): Promise<AgentFiles | null> {
  const record = await readRecord(id);
  if (!record) return null;
  // Four files in one directory: independent reads, one await.
  const [agentMd, soulMd, memoryMd, lessonsMd] = await Promise.all([
    readText(resolve(dirOf(id), "AGENT.md")),
    readText(resolve(dirOf(id), "SOUL.md")),
    readText(memoryPath(id)),
    readText(lessonsPath(id)),
  ]);
  return { record, agentMd, soulMd, memoryMd, lessonsMd };
}

export async function writeAgent(input: AgentInput): Promise<AgentFiles> {
  const fallback = await resolveDefaultModel();
  const id = slugify(input.id ?? input.name);
  const existing = await readRecord(id);
  const record: AgentRecord = {
    id,
    name: input.name.trim() || id,
    provider: input.provider ?? existing?.provider ?? fallback.provider,
    modelId: input.modelId ?? existing?.modelId ?? fallback.modelId,
    thinkingLevel: input.thinkingLevel ?? existing?.thinkingLevel ?? (await defaultThinkingLevel()),
    tools: input.tools ?? existing?.tools ?? [...DEFAULT_AGENT_TOOLS],
    vision: input.vision ?? existing?.vision ?? "auto",
    responsibility: input.responsibility ?? existing?.responsibility,
    cwd: input.cwd ?? existing?.cwd,
    enabled: input.enabled ?? existing?.enabled ?? true,
    color: input.color ?? existing?.color,
    avatar: input.avatar ?? existing?.avatar,
    permissions: input.permissions ?? existing?.permissions,
    blockedTools: input.blockedTools ?? existing?.blockedTools,
    allowedPaths: input.allowedPaths ?? existing?.allowedPaths,
    mesh: input.mesh ?? existing?.mesh,
    telegramBot:
      input.telegramBot === null ? undefined : input.telegramBot ?? existing?.telegramBot,
  };
  await writeText(resolve(dirOf(id), "agent.json"), JSON.stringify(record, null, 2) + "\n");
  if (input.agentMd !== undefined) await writeText(resolve(dirOf(id), "AGENT.md"), input.agentMd);
  else if (!existing) await writeText(resolve(dirOf(id), "AGENT.md"), AGENT_TEMPLATE);
  if (input.soulMd !== undefined) await writeText(resolve(dirOf(id), "SOUL.md"), input.soulMd);
  else if (!existing) await writeText(resolve(dirOf(id), "SOUL.md"), SOUL_TEMPLATE);
  // The announced scratch path must exist before any prompt mentions it.
  await ensureAgentTmp(id);
  const files = await readAgent(id);
  if (!files) throw new Error("failed to write agent: " + id);
  emitAgents();
  return files;
}

/** Toggle one agent without touching the rest of its settings. */
export async function setAgentEnabled(id: string, enabled: boolean): Promise<AgentFiles | null> {
  const existing = await readRecord(id);
  if (!existing) return null;
  return writeAgent({ ...existing, id, enabled });
}

/**
 * Set reasoning effort, globally or for one agent.
 *
 * The owner asked for one thinking level across every model, so the level is written in two places that
 * must not disagree: the config default, which every agent without its own choice inherits and every new
 * agent is created with, and the `thinkingLevel` of each existing agent record, which the harness reads
 * per conversation. Writing only the default would leave every existing agent on its old level, which is
 * exactly the case where the setting would look broken.
 */
export async function applyThinkingLevel(
  level: ThinkingLevel,
  options: { agentId?: string } = {},
): Promise<{ level: ThinkingLevel; agents: string[] }> {
  await updateConfig({ defaults: { thinkingLevel: level } });
  const targets = options.agentId
    ? (await readRecord(options.agentId)) ? [options.agentId] : []
    : (await listAgents()).map((agent) => agent.id);
  const changed = await Promise.all(
    targets.map(async (id) => {
      const record = await readRecord(id);
      if (!record) return null;
      if (record.thinkingLevel === level) return id;
      await writeAgent({ ...record, id, thinkingLevel: level });
      return id;
    }),
  );
  return { level, agents: changed.filter((id): id is string => id !== null) };
}

export async function deleteAgent(id: string): Promise<boolean> {
  const record = await readRecord(id);
  if (!record) return false;
  await rm(dirOf(id), { recursive: true, force: true });
  emitAgents();
  return true;
}

/**
 * Replace an agent's lessons file with a consolidated list.
 *
 * The learning layer rewrites rather than appends here: consolidation is the one operation that removes
 * lessons, because two threads can teach the same thing and a stale lesson is worse than a missing one. The
 * history of the file is not kept — MEMORY.md and the thread transcripts remain the record of why.
 */
export async function writeLessons(id: string, notes: readonly string[]): Promise<void> {
  const clean = notes.map((note) => note.replace(/\s+/g, " ").trim()).filter((note) => note.length > 0);
  const day = new Date().toISOString().slice(0, 10);
  const body = clean.length > 0 ? "# Lessons\n\n" + clean.map((note) => "- " + day + " \u00b7 " + note).join("\n") + "\n" : "";
  await queueMemoryWrite("lessons:" + id, () => writeText(lessonsPath(id), body));
}

/** Notes rendered into the prompt; older ones stay on disk instead of crowding out the conversation. */
const MEMORY_RENDER_LIMIT = 40;

/** The agent's scratch directory: ~/tmp/<id>, created on save and on boot. */
export function agentTmpDir(id: string): string {
  return resolve(agentTmpRoot, id);
}

/** Announce a path only once it exists. */
export async function ensureAgentTmp(id: string): Promise<string> {
  const dir = agentTmpDir(id);
  await mkdir(dir, { recursive: true });
  return dir;
}

export function memoryPath(id: string): string {
  return resolve(dirOf(id), "MEMORY.md");
}

/**
 * The agent's lessons file: how it learned to work.
 *
 * MEMORY.md holds facts ("the MiFi admin is at 192.168.100.1"); this file holds method ("probe the LAN
 * before asking the owner which device is which", "run the type check before claiming a fix"). Keeping them
 * apart is what makes the second one grow: a lesson is only useful if it is generic enough to apply to the
 * next task, and mixing it with facts is how memory turns into a changelog.
 */
export function lessonsPath(id: string): string {
  return resolve(dirOf(id), "LESSONS.md");
}

export async function readLessons(id: string): Promise<string> {
  return readText(lessonsPath(id));
}

/** Append one lesson, deduped and serialised per agent exactly like a memory note. */
export async function appendLesson(id: string, note: string): Promise<{ saved: boolean; line: string }> {
  const clean = note.replace(/\s+/g, " ").trim().slice(0, 500);
  if (!clean) throw new Error("a lesson cannot be empty");

  return queueMemoryWrite("lessons:" + id, async () => {
    const existing = await readLessons(id);
    const line = "- " + new Date().toISOString().slice(0, 10) + " \u00b7 " + clean;
    const lower = clean.toLowerCase();
    const duplicate = existing
      .split("\n")
      .some((entry) => entry.trim().toLowerCase().endsWith(lower));
    if (duplicate) return { saved: false, line };

    const body =
      existing.trim().length > 0 ? existing.trimEnd() + "\n" + line + "\n" : "# Lessons\n\n" + line + "\n";
    await writeText(lessonsPath(id), body);
    return { saved: true, line };
  });
}

export async function readMemory(id: string): Promise<string> {
  return readText(memoryPath(id));
}

/**
 * Append one note to an agent's memory.
 *
 * This runs inside a tool call, so it must not reach the model again by itself: the saved line is echoed back
 * in the tool result instead. A note already present (same day, or the same sentence from an earlier day) is
 * reported rather than duplicated, because a model that repeats itself should not grow the file.
 */
export async function appendMemory(id: string, note: string): Promise<{ saved: boolean; line: string }> {
  const clean = note.replace(/\s+/g, " ").trim().slice(0, 500);
  if (!clean) throw new Error("a memory note cannot be empty");

  return queueMemoryWrite(id, async () => {
    const existing = await readMemory(id);
    const line = "- " + new Date().toISOString().slice(0, 10) + " \u00b7 " + clean;
    const lower = clean.toLowerCase();
    const duplicate = existing
      .split("\n")
      .some((entry) => entry.trim().toLowerCase().endsWith(lower));
    if (duplicate) return { saved: false, line };

    const body = existing.trim().length > 0 ? existing.trimEnd() + "\n" + line + "\n" : "# Memory\n\n" + line + "\n";
    await writeText(memoryPath(id), body);
    return { saved: true, line };
  });
}

/**
 * The notes the agent saved with `remember`. Only the newest `MEMORY_RENDER_LIMIT` are rendered: memory is
 * meant to inform the prompt, not to become the conversation.
 */
function memorySection(memoryMd: string): string {
  const notes = memoryNotes(memoryMd);
  if (notes.length === 0) return "";
  const kept = notes.slice(-MEMORY_RENDER_LIMIT);
  const omitted = notes.length - kept.length;
  return [
    "## Memory",
    "",
    "Notes you saved with the `remember` tool. They are yours in every thread, so treat them as things you already know.",
    "",
    ...(omitted > 0 ? ["(" + omitted + " older notes are on disk but omitted here)", ""] : []),
    ...kept,
  ].join("\n");
}

/** How many lessons are rendered: method should shape the approach, not fill the context window. */
const LESSONS_RENDER_LIMIT = 15;

/**
 * The lessons block: the agent's own hard-won method, oldest dropped first.
 *
 * It is rendered as guidance rather than fact, because that is what changes behaviour. A model that reads
 * "check whether the interface is already managed before restarting NetworkManager" plans differently on the
 * next task; the same sentence stored as a fact is just trivia it skips.
 */
function lessonsSection(lessonsMd: string): string {
  const notes = lessonsMd
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "));
  if (notes.length === 0) return "";
  const kept = notes.slice(-LESSONS_RENDER_LIMIT);
  const omitted = notes.length - kept.length;
  return [
    "## Lessons you learned",
    "",
    "Method you picked up from previous work, distilled after those threads ended. Treat them as your own past",
    "experience: let them shape how you plan and which checks you run before you claim something works.",
    "",
    ...(omitted > 0 ? ["(" + omitted + " older lessons are on disk but omitted here)", ""] : []),
    ...kept,
  ].join("\n");
}

/**
 * App-level working rules, present on every request.
 *
 * The first rule is about choosing an executor: a coding request is the one moment the owner may want the work
 * to happen in a different CLI that is already logged in, so the agent asks once instead of assuming. The
 * terminal rule is the complement — the shell is the agent's tool, and the owner reads the result in the
 * thread, so a reply must never tell them to open a terminal and look for themselves.
 */
function workingSection(): string {
  return [
    "## Working rules",
    "",
    "When the owner asks you to write, fix or refactor code, ask once with the `question` tool which executor to use:",
    "`Durable agents (me)` keeps the work in this thread; `pi` and `opencode` hand it to that CLI, which is already logged in for this user.",
    "Do not ask again in a thread where the owner already chose. If one executor is unavailable, say so and offer the rest.",
    "Use the `terminal` tool for builds, tests, git and inspection. Never tell the owner to open a terminal: report what changed (files, diff stat, the decisive test lines) in your answer.",
    "Privileged maintenance (system cleanup, memory caches, package updates, or a root command the owner explicitly wants) goes through the `sudo` tool, never through `terminal` or `bash`: the daemon sandbox blocks sudo there, and the tool asks the owner before anything runs.",
    "Do not claim a privileged command ran until the tool returns its output, and do not retry a command the owner denied.",
    "When you hand a task to `pi` or `opencode` through the `coding` tool, relay the useful part of its output and name the files it touched.",
  ].join("\n");
}

/**
 * The repair rule, on every request: a defect found while working is fixed after the task, then handed back
 * to the owner as a restart question.
 *
 * Two things must stay true or the rule becomes harmful. The task comes first, because an owner waiting on an
 * answer does not want it delayed by a refactor of something unrelated. And the restart is the owner's call:
 * the running daemon keeps serving the old code, so only they know whether now is a good moment to interrupt.
 */
function repairSection(): string {
  return [
    "## Issues you find",
    "",
    "If doing your task shows you a real defect in the durable-agents system itself (its source checkout, tools, workflow or config), finish the task you were given first and answer it.",
    "Then repair the defect in the same thread: make the smallest correct change, run `npm run check`, and report the files you changed.",
    "Do not restart on your own. Ask the owner with the `question` tool whether to restart now (`Restart now` / `Not now`), and only on yes call `system_apply` to load the repair.",
    "If the defect is unrelated to the task or the fix is risky, say what you found and let the owner decide instead of editing.",
  ].join("\n");
}

/** Where this agent may write scripts, named explicitly so it never invents a shared directory. */
function scratchSection(id: string): string {
  return [
    "## Scratch space",
    "",
    "Your own directory is `" + agentTmpDir(id) + "`. Put scripts and throwaway files there.",
    "Every agent has its own directory; do not write into another agent's.",
  ].join("\n");
}

/**
 * How the fleet learns, on every request.
 *
 * This is the part that stops a repeated conversation. A memory note nobody reads before asking again has
 * saved nothing, so the rule is order-of-operations — look first, ask second, write down the answer — and it
 * names the two stores by the tool that writes each one, because "save it somewhere" is what produced the
 * duplication this replaces.
 */
function learningSection(): string {
  return [
    "## Learning",
    "",
    "Before asking the owner something, check owner preferences and your memory: if the answer is already there," +
      " use it instead of asking again.",
    "When the owner corrects you, states a preference, or explains how they want work done, save it in the same" +
      " turn: `prefer` when it should hold for every agent, `remember` when it is only yours.",
    "Save the lesson, not the task: a note is durable if it still helps a month from now. Never save secrets.",
    "A thread that has been quiet for a while is also distilled automatically into these two stores, so write" +
      " down what the automatic pass would miss rather than repeating what it will capture.",
  ].join("\n");
}

/** System-prompt instructions: SOUL (who you are), AGENT (rules), memory (what you learned), then scratch space. */
export function renderInstructions(files: AgentFiles): string {
  const parts: string[] = [];
  if (files.soulMd.trim()) parts.push("## SOUL.md\n\n" + files.soulMd.trim());
  if (files.agentMd.trim()) parts.push("## AGENT.md\n\n" + files.agentMd.trim());
  const preferences = preferencesSection(cachedPreferences());
  if (preferences) parts.push(preferences);
  const memory = memorySection(files.memoryMd);
  if (memory) parts.push(memory);
  const lessons = lessonsSection(files.lessonsMd);
  if (lessons) parts.push(lessons);
  parts.push(learningSection());
  parts.push(workingSection());
  parts.push(repairSection());
  parts.push(scratchSection(files.record.id));
  return parts.join("\n\n");
}

function textOfAssistant(message: unknown): string {
  if (!message || typeof message !== "object" || !("content" in message)) return "";
  const content = message.content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block && typeof block === "object" && "text" in block) {
      const value: unknown = block.text;
      if (typeof value === "string") text += value;
    }
  }
  return text;
}

/**
 * One-line area-of-responsibility suggestion from SOUL.md.
 * Stateless call (no conversation) with a sessionId, which the opencode provider requires.
 */
export async function suggestResponsibility(soulMd: string): Promise<string> {
  const ref = await resolveDefaultModel();
  const model = await models.getModel(ref.provider, ref.modelId);
  if (!model) throw new Error("model unavailable: " + ref.provider + "/" + ref.modelId);
  const answer = await models.completeSimple(
    model,
    {
      systemPrompt:
        "Write ONE line (max 18 words) describing the area of responsibility of the agent below. No quotes, no filler.",
      messages: [
        { role: "user", content: soulMd.slice(0, 4000) || "(SOUL.md is still empty)", timestamp: Date.now() },
      ],
    },
    { sessionId: "agent-responsibility" },
  );
  if (answer?.usage) {
    await recordStatelessUsage({
      source: "suggest-responsibility",
      provider: ref.provider,
      modelId: ref.modelId,
      usage: answer.usage,
      at: answer.timestamp,
    });
  }
  const line = textOfAssistant(answer).trim().split("\n")[0] ?? "";
  return line.slice(0, 200);
}