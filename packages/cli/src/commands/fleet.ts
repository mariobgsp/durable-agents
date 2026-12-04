import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { flag, has, numberFlag } from "../args.ts";
import { bytes, fail, json, paint, print, tableText } from "../output.ts";
import { call, command, need, only, out, type Ctx } from "../harness.ts";
import { runAttached } from "../exec.ts";
import { ask, choose, confirm, interactive, secret } from "../prompts.ts";
import { useBotRegistry } from "../bots.ts";
import { withDaemon } from "../client.ts";
import { createAgent, deleteAgent, setEnabled, updateAgent, writeAgentDoc } from "../../../core/src/agent-admin.ts";
import { docHistory, readDocs, restoreDoc } from "../../../core/src/doc-store.ts";
import { appendLesson, appendMemory, isThinkingLevel, lessonsPath, listAgents, memoryPath, readAgent, readLessons, readMemory, suggestResponsibility, THINKING_LEVELS } from "../../../core/src/agents.ts";
import { allSessionRecords } from "../../../core/src/sessions.ts";
import { configPath } from "../../../core/src/paths.ts";
import { defaultCwd, readConfig, updateConfig, validateConfig, writeConfig, type DuraConfig } from "../../../core/src/config.ts";
import { addProviderKey, builtinProviderIds, EXTRA_CONFIG_PROVIDERS, KEY_ONLY_PROVIDERS, providerRows, registerProvider, removeProviderKey, testProvider } from "../../../core/src/providers.ts";
import { models, providerStatus } from "../../../core/src/models.ts";
import { createOrchestrator, hydrateOrchestrator, replaceOrchestrator, setOrchestrator } from "../../../core/src/orchestrator.ts";
import { recallMemories } from "../../../core/src/recall.ts";
import { deleteSecret, listSecrets, putSecret, vaultStatus } from "../../../core/src/vault-store.ts";

function getPath(value: unknown, keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function setPath(value: unknown, keys: string[], next: unknown): void {
  let current = value as Record<string, unknown>;
  for (const key of keys.slice(0, -1)) {
    if (typeof current[key] !== "object" || current[key] === null) current[key] = {};
    current = current[key] as Record<string, unknown>;
  }
  const last = keys.at(-1);
  if (last) current[last] = next;
}

function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export const runConfig = command("get", "usage: dura config <get|set|edit|validate>", {
  validate: async () => {
    const config = await readConfig({ fresh: true });
    const problems = validateConfig(config);
    json({ ok: problems.length === 0, path: configPath, version: config.version, active: config.chat.active, problems });
    if (problems.length === 0) return;
    print([paint("red", "invalid config:"), ...problems.map((problem) => "· " + problem)].join("\n"));
    process.exit(1);
  },
  edit: async () => {
    const editor = process.env.VISUAL ?? process.env.EDITOR ?? "vi";
    const child = spawn(editor, [configPath], { stdio: "inherit" });
    await new Promise<void>((done, failed) => {
      child.on("exit", (code) => (code === 0 ? done() : failed(new Error("editor exited " + code))));
      child.on("error", failed);
    });
    await readConfig({ fresh: true });
  },
  get: async ({ rest, json: asJson }) => {
    const config = await readConfig({ fresh: true });
    const keys = rest.flatMap((part) => part.split(".")).filter(Boolean);
    const value = keys.length > 0 ? getPath(config, keys) : config;
    if (asJson) json(value ?? null);
    else if (typeof value === "string") print(value);
    else print(JSON.stringify(value, null, 2));
  },
  set: async ({ rest }) => {
    const assignment = rest[0];
    if (!assignment || !assignment.includes("=")) fail("usage: dura config set key.path=value", 2);
    const [rawKey, rawValue] = assignment.split("=", 2);
    const keys = (rawKey ?? "").split(".").filter(Boolean);
    if (keys.length === 0) fail("invalid key", 2);
    const config = await readConfig({ fresh: true });
    setPath(config, keys, parseValue(rawValue ?? ""));
    const problems = validateConfig(config as DuraConfig);
    if (problems.length > 0) fail("invalid config: " + problems.join("; "), 2);
    await writeConfig(config as DuraConfig);
    json({ ok: true, key: keys.join("."), value: getPath(config, keys) });
  },
});

export const runVault = command("list", "usage: dura vault <list|set|delete>", {
  list: async (c) => {
    const status = vaultStatus();
    const entries = listSecrets();
    out(c, { status, entries }, (list) => [
      paint("dim", "vault " + list.status.masked + " · " + list.status.count + " secrets · key " + (list.status.keyPresent ? "present" : "missing")),
      tableText(["id", "label", "username", "updated"], list.entries.map((entry) => [entry.id.slice(0, 8), entry.label, entry.hasUsername ? "yes" : "-", new Date(entry.updatedAt).toLocaleDateString()])),
    ]);
  },
  set: async (c) => {
    const label = need(c.arg, "usage: dura vault set <label> [--username x] [--url x]");
    const value = await secret("Secret value for " + label);
    if (!value) fail("empty secret", 2);
    const url = flag(c.parsed, "url");
    const entry = putSecret({ label, username: flag(c.parsed, "username") ?? "", secret: value, ...(url ? { url } : {}) });
    out(c, entry, (stored) => paint("green", "stored") + " " + label + " (" + stored.id.slice(0, 8) + ")");
  },
  delete: async (c) => print(deleteSecret(need(c.arg, "usage: dura vault delete <id>")) ? "deleted" : "not found"),
});

type StorageReport = Record<string, number>;

export const runStorage = command("report", "usage: dura storage <report|cleanup|purge>", {
  report: async (c) => {
    out(c, await call<StorageReport>("storage.report"), (report) => [
      tableText(["area", "size"], Object.entries(report).filter(([key]) => key !== "totalBytes").map(([key, value]) => [key.replace(/Bytes$/, ""), bytes(value)])),
      "",
      paint("bold", "total") + " " + bytes(report.totalBytes ?? 0),
    ]);
  },
  cleanup: async (c) => {
    out(c, await call<Record<string, unknown>>("storage.cleanup"), (result) => paint("green", "reclaimed") + " " + bytes(Number(result.reclaimedBytes ?? 0)));
  },
  purge: async (c) => {
    const id = need(c.arg, "usage: dura storage purge <session-id> --yes");
    if (!has(c.parsed, "yes")) fail("purge is irreversible; pass --yes and the session id", 4);
    out(c, await call("sessions.purge", { id }), () => paint("yellow", "purged") + " " + id + " (export written first)");
  },
});

type Numbers = { turns: number; tokens: number; cost: number; input: number; output: number; cacheRead: number; cacheWrite: number };
type UsageReport = {
  generatedAt: number;
  totals: Numbers & { sessions: number; toolCalls: number };
  periods: Record<string, Numbers>;
  agents: { id: string; name: string; all: Numbers; today: Numbers; month: Numbers }[];
  models: (Numbers & { provider: string; modelId: string })[];
  tools: { name: string; calls: number; errors: number; avgMs: number }[];
};

export const runUsage = only(async (c) => {
  const period = flag(c.parsed, "period") ?? "today";
  const report = await call<UsageReport>("usage.report");
  if (c.json) return json(report);
  const selected = report.periods[period] ?? report.periods["today"];
  const counts = selected && "turns " + selected.turns + " · tokens " + selected.tokens.toLocaleString("en-US") + " (in " + selected.input.toLocaleString("en-US") + ", out " + selected.output.toLocaleString("en-US") + ", cached " + selected.cacheRead.toLocaleString("en-US") + ")" + (selected.cost > 0 ? " · $" + selected.cost.toFixed(4) : "");
  const agentRows = tableText(["agent", "today tokens", "month tokens", "all tokens"], report.agents.map((agent) => [agent.name + " (" + agent.id + ")", String(agent.today.tokens), String(agent.month.tokens), String(agent.all.tokens)]));
  const modelRows = report.models.length > 0 ? ["", tableText(["model", "tokens", "turns"], report.models.map((model) => [model.provider + "/" + model.modelId, String(model.tokens), String(model.turns)]))] : [];
  print([paint("bold", "usage · " + period), ...(counts ? [counts] : []), "", agentRows, ...modelRows].join("\n"));
});

type Schedule = { id: string; agentId: string; name: string; cron: string; enabled: boolean; nextRunAt?: number; lastStatus?: string; lastRunAt?: number };

export const runSchedule = command("list", "usage: dura schedule <list|create|delete|run|pause|resume>", {
  list: async (c) => {
    const schedules = await call<Schedule[]>("schedules.list");
    out(c, schedules, schedules.length === 0 ? "no schedules" : tableText(["id", "agent", "name", "cron", "next", "state"], schedules.map((schedule) => [schedule.id.slice(0, 8), schedule.agentId, schedule.name, schedule.cron, schedule.nextRunAt ? new Date(schedule.nextRunAt).toLocaleString() : "-", schedule.enabled ? schedule.lastStatus ?? "enabled" : "paused"])));
  },
  create: async (c) => {
    const agentId = flag(c.parsed, "agent") ?? fail("usage: dura schedule create --agent <id> --name <name> --cron <expr> --prompt <text>", 2);
    const cron = flag(c.parsed, "cron") ?? fail("--cron is required (5 fields)", 2);
    const prompt = flag(c.parsed, "prompt") ?? fail("--prompt is required", 2);
    const name = flag(c.parsed, "name") ?? "Schedule";
    const schedule = await call<Schedule>("schedules.create", { input: { agentId, name, cron, prompt, enabled: !has(c.parsed, "paused") } });
    out(c, schedule, paint("green", "created") + " " + schedule.id + " · next " + (schedule.nextRunAt ? new Date(schedule.nextRunAt).toLocaleString() : "-"));
  },
  delete: async (c) => {
    const id = need(c.arg, "usage: dura schedule delete <id>");
    print((await call<boolean>("schedules.delete", { id })) ? "deleted " + id : "not found: " + id);
  },
  run: async (c) => {
    const result = await call("schedules.run", { id: need(c.arg, "usage: dura schedule run <id>") });
    out(c, result, JSON.stringify(result));
  },
  pause: async (c) => setEnabledSchedule(c, false),
  resume: async (c) => setEnabledSchedule(c, true),
});

async function setEnabledSchedule(c: Ctx, enabled: boolean): Promise<void> {
  const id = need(c.arg, "usage: dura schedule " + (enabled ? "resume" : "pause") + " <id>");
  const schedule = await call<Schedule>("schedules.update", { id, patch: { enabled } });
  print(schedule.name + " " + (schedule.enabled ? "resumed" : "paused"));
}

export const runMemory = only(async (c) => {
  const parsed = c.parsed;
  const [agentId, action = "list", ...rest] = parsed.positional;
  if (agentId === undefined) {
    const agents = await listAgents();
    if (c.json) return json(agents.map((agent) => ({ id: agent.id, name: agent.name })));
    for (const agent of agents) print(agent.id + "  " + agent.name);
    return;
  }
  if (!(await listAgents()).some((agent) => agent.id === agentId)) fail("unknown agent: " + agentId, 4);
  const note = rest.join(" ").trim();
  if (action === "list") {
    const memory = await readMemory(agentId);
    out(c, { agentId, memory }, memory.trim() || paint("dim", "(no memory yet)"));
  } else if (action === "lessons") {
    const lessons = await readLessons(agentId);
    out(c, { agentId, lessons }, lessons.trim() || paint("dim", "(no lessons yet)"));
  }
  else if (action === "add") {
    if (!note) fail("usage: dura memory <agent> add <note>", 2);
    const saved = await appendMemory(agentId, note);
    out(c, saved, saved.saved ? "saved: " + saved.line : "already in memory: " + saved.line);
  } else if (action === "lesson") {
    if (!note) fail("usage: dura memory <agent> lesson <note>", 2);
    const saved = await appendLesson(agentId, note);
    out(c, saved, saved.saved ? "saved: " + saved.line : "already learned: " + saved.line);
  } else if (action === "recall") {
    // Same scorer the prompt-time recall uses, run by hand: keyword overlap with a recency tilt.
    if (!note) fail("usage: dura memory <agent> recall <query>", 2);
    const matches = [
      ...recallMemories(await readMemory(agentId), note).map((line) => ({ source: "memory", line })),
      ...recallMemories(await readLessons(agentId), note).map((line) => ({ source: "lesson", line })),
    ];
    if (c.json) json({ agentId, query: rest.join(" ").trim(), matches });
    else if (matches.length === 0) print(paint("dim", "(no matching notes)"));
    else for (const match of matches) print(paint("dim", match.source + ":") + " " + match.line);
  } else if (action === "edit") fail("edit the files directly: " + memoryPath(agentId) + " · " + lessonsPath(agentId), 2);
  else fail("usage: dura memory <agent> [list|add <note>|lessons|lesson <note>|recall <query>|edit]", 2);
});

type LearnSession = { id: string; title: string; updatedAt: number; deletedAt?: number };
type SweepResult = { threads: number; distilled: number; preferences: number; memory: number; lessons: number; consolidated: string[] };
type LearnResult = { conversationId: string; agentId: string | null; preferences: string[]; memory: string[]; lessons: string[]; skipped?: string; error?: string };

export const runLearn = only(async (c) => {
  const parsed = c.parsed;
  const [target] = parsed.positional;
  if (target === "suggest") {
    // Proactive suggestions without waking the daemon: the newest lessons per agent are the closest
    // thing to advice the stored memory can give, and reading one small file per agent costs nothing.
    const one = parsed.positional[1];
    const agents = (await listAgents()).filter((agent) => !one || agent.id === one);
    if (one && agents.length === 0) fail("unknown agent: " + one, 4);
    const limit = Math.max(1, numberFlag(parsed, "recent") ?? 3);
    const suggestions = (await Promise.all(agents.map(async (agent) => ({ agentId: agent.id, lessons: (await readLessons(agent.id)).split("\n").map((line) => line.trim()).filter((line) => line.startsWith("- ")).slice(-limit) })))).filter((entry) => entry.lessons.length > 0);
    if (c.json) return json({ suggestions });
    if (suggestions.length === 0) return print(paint("dim", "(no lessons yet - distill a thread first)"));
    for (const entry of suggestions) print([paint("bold", entry.agentId), ...entry.lessons.map((lesson) => "  suggest: " + lesson.replace(/^-\s*/, ""))].join("\n"));
    return;
  }
  if (target === "sweep") {
    const swept = await call<SweepResult>("learning.sweep");
    return out(c, swept, (result) => [
      result.threads + " thread(s) examined, " + result.distilled + " distilled: " + result.preferences + " preference(s), " + result.memory + " memory, " + result.lessons + " lesson(s)",
      ...(result.consolidated.length > 0 ? [paint("dim", "consolidated: " + result.consolidated.join(", "))] : []),
    ]);
  }
  if (target === "prefs" || target === "preferences") {
    const preferences = await call<string[]>("preferences.list", {});
    return out(c, { preferences }, () => (preferences.length > 0 ? preferences.join("\n") : paint("dim", "(no owner preferences yet)")));
  }
  const results = await withDaemon(async (client) => {
    const sessions = (await client.request<LearnSession[]>("sessions.list", {})).filter((session) => !session.deletedAt);
    if (sessions.length === 0) fail("no threads to learn from", 4);
    let ids: string[] = [];
    if (target) {
      if (!sessions.some((session) => session.id === target)) fail("unknown thread: " + target, 4);
      ids = [target];
    } else {
      ids = sessions.slice(0, has(parsed, "all") ? sessions.length : Math.max(1, numberFlag(parsed, "recent") ?? 5)).map((session) => session.id);
    }
    const out: { session: LearnSession; result: LearnResult }[] = [];
    for (const id of ids) {
      out.push({ session: sessions.find((entry) => entry.id === id)!, result: await client.request<LearnResult>("learning.distill", { id, forced: true }) });
    }
    return out;
  });
  if (c.json) return json(results);
  for (const { session, result } of results) {
    const total = result.preferences.length + result.memory.length + result.lessons.length;
    print([
      (result.skipped ? paint("dim", "skipped " + result.skipped) : total + " new note(s)") + "  " + paint("dim", (session.title || session.id) + " (" + session.id + ")"),
      ...result.preferences.map((note) => "  prefer: " + note),
      ...result.memory.map((note) => "  memory: " + note),
      ...result.lessons.map((note) => "  lesson: " + note),
    ].join("\n"));
  }
});

export const runOrchestrator = command("show", "usage: dura orchestrator <show|set|replace|create> [agent-id]", {
  show: async (c) => {
    await hydrateOrchestrator();
    const id = (await readConfig({ fresh: true })).orchestrator.agentId;
    const files = id ? await readAgent(id) : null;
    if (c.json) return json({ agentId: id, agent: files?.record ?? null });
    if (!files) return print([paint("yellow", "no orchestrator configured"), "create one with: dura orchestrator create"].join("\n"));
    print([paint("bold", "orchestrator: " + files.record.name + " (" + id + ")"), "model " + files.record.provider + "/" + files.record.modelId + " · bot " + (files.record.telegramBot ?? "default")].join("\n"));
  },
  set: async (c) => setOrReplace(c, false),
  replace: async (c) => setOrReplace(c, true),
  create: async (c) => {
    await hydrateOrchestrator();
    const labels = await useBotRegistry();
    if (labels.length === 0) fail("no Telegram bot configured; run dura init step 3 or dura bot add", 4);
    const exists = (await readConfig({ fresh: true })).orchestrator.agentId;
    if (exists && !has(c.parsed, "yes") && (!interactive() || !(await confirm("An orchestrator already exists; replace it?", false)))) return;
    let bot = flag(c.parsed, "bot");
    if (!bot) {
      if (!interactive() && labels.length > 1) fail("several bots; pass --bot", 2);
      bot = labels[0];
    }
    if (!labels.includes(bot ?? "")) fail("unknown bot: " + bot, 4);
    const name = flag(c.parsed, "name") ?? (has(c.parsed, "yes") ? "Orchestrator" : await ask("Orchestrator name", "Orchestrator"));
    const files = await createOrchestrator({
      id: flag(c.parsed, "id") ?? "orchestrator",
      name,
      responsibility: flag(c.parsed, "responsibility") ?? undefined,
      telegramBot: bot,
      ...(flag(c.parsed, "model") ? { modelId: flag(c.parsed, "model") } : {}),
    });
    if (c.json) return json(files.record);
    print([paint("green", "orchestrator created") + " " + files.record.id + " on bot " + bot, "chat: message @" + bot].join("\n"));
  },
});

async function setOrReplace(c: Ctx, replace: boolean): Promise<void> {
  await hydrateOrchestrator();
  const id = need(c.arg, "usage: dura orchestrator " + (replace ? "replace" : "set") + " <agent-id>");
  if (replace && !has(c.parsed, "yes") && interactive()) {
    const previous = (await readConfig({ fresh: true })).orchestrator.agentId;
    if (!(await confirm("Replace orchestrator " + (previous ?? "(none)") + " with " + id + "?", true))) return;
  }
  if (replace) await replaceOrchestrator(id, { removeOld: has(c.parsed, "remove-old") });
  else await setOrchestrator(id);
  print(paint("green", "orchestrator") + " " + id);
}

export const runProvider = command("list", "usage: dura provider <list|add|models|test|remove|default|status>", {
  list: async (c) => {
    const ids = has(c.parsed, "all") ? await builtinProviderIds() : (await readConfig({ fresh: true })).models.registered;
    const rows = await providerRows(ids);
    out(c, rows, tableText(["provider", "state", "note"], rows.map((row) => [
      row.id,
      row.configured ? paint("green", "configured") + (row.source ? " · " + row.source : "") : paint("yellow", "no credential"),
      EXTRA_CONFIG_PROVIDERS.has(row.id) ? "needs extra configuration" : KEY_ONLY_PROVIDERS.has(row.id) ? "key only" : "catalog entry",
    ])));
  },
  add: async (c) => {
    const target = c.arg ?? fail("usage: dura provider add <provider> [--key | --key-stdin] [--model <id>] [--default]", 2);
    if (EXTRA_CONFIG_PROVIDERS.has(target)) fail(target + " needs an endpoint, region or OAuth and is not supported by the key wizard yet", 4);
    let key = flag(c.parsed, "key");
    if (!key && has(c.parsed, "key-stdin")) key = await secret("API key");
    if (!key) key = await secret("API key for " + target);
    const result = await addProviderKey(target, key);
    await updateConfig({ models: { registered: [...new Set([...(await readConfig({ fresh: true })).models.registered, target])] } });
    if (flag(c.parsed, "model")) await updateConfig({ models: { default: { provider: target, modelId: flag(c.parsed, "model") ?? "" } } });
    if (has(c.parsed, "default") && !flag(c.parsed, "model")) {
      const first = ((await models.getAvailable(target))[0] as { id?: unknown } | undefined)?.id;
      if (typeof first === "string") await updateConfig({ models: { default: { provider: target, modelId: first } } });
    }
    out(c, result, paint("green", "saved and verified") + " " + target + " · " + result.models + " models");
  },
  models: async (c) => {
    const target = need(c.arg, "usage: dura provider models <provider>");
    registerProvider(target);
    const available = await models.getAvailable(target);
    out(c, available, tableText(["model", "context", "input", "cost/1M in"], available.slice(0, 50).map((model) => {
      const typed = model as { id?: string; contextWindow?: number; input?: string[]; cost?: { input?: number } };
      return [String(typed.id ?? "?"), String(typed.contextWindow ?? "?"), (typed.input ?? []).join(","), String(typed.cost?.input ?? 0)];
    })));
  },
  test: async (c) => {
    const result = await testProvider(need(c.arg, "usage: dura provider test <provider> [model]"), c.rest[1]);
    out(c, result, (tested) => [paint("green", "ok") + " " + tested.provider + " · " + tested.models + " models · " + tested.ms + "ms", ...(tested.answered ? ["answer: " + tested.answered] : [])]);
  },
  remove: async (c) => {
    const target = need(c.arg, "usage: dura provider remove <provider>");
    if ((await readConfig({ fresh: true })).models.default.provider === target) fail(target + " is the default provider; set another default first", 4);
    const result = await removeProviderKey(target);
    out(c, result, (removed) => [removed.removed ? "removed the app key for " + target : "no app key for " + target, ...(removed.stillInPiAuth ? [paint("yellow", "a credential still resolves from ~/.pi/agent/auth.json")] : [])]);
  },
  default: async (c) => {
    const provider = need(c.arg, "usage: dura provider default <provider> [model]");
    registerProvider(provider);
    const available = await models.getAvailable(provider);
    const modelId = c.rest[1] ?? (available[0] as { id?: unknown } | undefined)?.id;
    if (typeof modelId !== "string") fail("no model available for " + provider, 1);
    await updateConfig({ models: { default: { provider, modelId } } });
    print("default model: " + provider + "/" + modelId);
  },
  status: async (c) => {
    const rows = await providerStatus();
    out(c, rows, tableText(["provider", "configured", "source"], rows.map((row) => [row.id, row.configured ? "yes" : "no", row.source ?? "-"])));
  },
});

function splitList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(",").map((part) => part.trim()).filter(Boolean);
}

function parseAssignment(assignment: string): { key: string; value: string } {
  const index = assignment.indexOf("=");
  if (index <= 0) fail("usage: dura agent set <id> key=value", 2);
  return { key: assignment.slice(0, index), value: assignment.slice(index + 1) };
}

export const runAgent = command("list", "usage: dura agent <list|show|create|set|enable|disable|delete|docs|edit-doc|restore-doc|suggest>", {
  list: async (c) => {
    const [agents, records, config] = await Promise.all([listAgents(), allSessionRecords(), readConfig()]);
    const threads = (id: string): number => records.filter((record) => record.agent === id && !record.deletedAt).length;
    if (c.json) return json(agents.map((agent) => ({ ...agent, threads: threads(agent.id), isOrchestrator: config.orchestrator.agentId === agent.id })));
    if (agents.length === 0) return print("no agents yet; run dura init (step 1) or dura agent create");
    print(tableText(["id", "name", "bot", "model", "state", "threads", "orchestrator"], agents.map((agent) => [
      agent.id,
      agent.name,
      agent.telegramBot ?? paint("yellow", "unpaired"),
      agent.provider + "/" + agent.modelId,
      agent.enabled === false ? paint("yellow", "disabled") : "enabled",
      String(threads(agent.id)),
      config.orchestrator.agentId === agent.id ? paint("green", "yes") : "",
    ])));
  },
  show: async (c) => {
    const id = need(c.arg, "usage: dura agent show <id> [--doc agent|soul]");
    const files = await readAgent(id);
    if (!files) fail("unknown agent: " + id, 4);
    const docs = await readDocs(id);
    if (c.json) return json({ record: files.record, agent: docs.agent, soul: docs.soul });
    const doc = flag(c.parsed, "doc");
    if (doc === "agent") return print(docs.agent.text);
    if (doc === "soul") return print(docs.soul.text);
    print([
      paint("bold", files.record.name + " (" + files.record.id + ")"),
      "model       " + files.record.provider + "/" + files.record.modelId,
      "bot         " + (files.record.telegramBot ?? "unpaired"),
      "tools       " + files.record.tools.join(", "),
      "permissions " + (files.record.permissions ?? "inferred") + " · cwd " + (files.record.cwd ?? "-"),
      "mesh        " + (files.record.mesh ?? "full") + " · " + (files.record.enabled === false ? "disabled" : "enabled"),
      "AGENT.md    " + docs.agent.sha256.slice(0, 12) + " · " + docs.agent.lines + " lines",
      "SOUL.md     " + docs.soul.sha256.slice(0, 12) + " · " + docs.soul.lines + " lines",
      "",
      paint("dim", "dura agent show " + id + " --doc agent|soul"),
    ].join("\n"));
  },
  create: async (c) => createInteractive(c),
  set: async (c) => {
    const id = need(c.arg, "usage: dura agent set <id> key=value [...]");
    await useBotRegistry();
    const patch: Record<string, unknown> = {};
    for (const { key, value } of c.rest.slice(1).map(parseAssignment)) {
      switch (key) {
        case "name":
        case "responsibility":
        case "provider":
        case "model":
        case "cwd":
        case "mesh":
        case "permissions":
          patch[key] = value;
          break;
        case "thinking":
        case "thinkingLevel":
          // One name for the level, so `thinking=high` works next to `model=` in the same command.
          if (!isThinkingLevel(value)) fail("thinking must be one of " + THINKING_LEVELS.join(", "), 2);
          patch.thinking = value;
          break;
        case "bot":
          // "none" or an empty value disconnects the bot instead of leaving the old pairing in place.
          patch.bot = value === "" || value === "none" ? null : value;
          break;
        case "enabled":
          patch.enabled = value === "true" || value === "1" || value === "yes";
          break;
        case "tools":
          patch.tools = splitList(value) ?? [];
          break;
        default:
          fail("unknown field: " + key, 2);
      }
    }
    const files = await updateAgent({
      id,
      name: (patch.name as string) ?? undefined,
      responsibility: (patch.responsibility as string) ?? undefined,
      provider: (patch.provider as string) ?? undefined,
      modelId: (patch.model as string) ?? undefined,
      cwd: (patch.cwd as string) ?? undefined,
      telegramBot: patch.bot === null ? null : ((patch.bot as string | undefined) ?? undefined),
      mesh: (patch.mesh as never) ?? undefined,
      thinkingLevel: (patch.thinking as never) ?? undefined,
      permissions: (patch.permissions as never) ?? undefined,
      tools: (patch.tools as string[]) ?? undefined,
      enabled: (patch.enabled as boolean) ?? undefined,
      caller: "cli",
    });
    out(c, files.record, paint("green", "updated") + " " + id);
  },
  enable: async (c) => toggleAgent(c, true),
  disable: async (c) => toggleAgent(c, false),
  delete: async (c) => {
    const id = need(c.arg, "usage: dura agent delete <id> [--yes]");
    if (!has(c.parsed, "yes") && interactive() && !(await confirm("Delete " + id + " and hide its threads?", false))) return;
    await deleteAgent(id, { confirm: id, caller: "cli" });
    print(paint("green", "deleted") + " " + id);
  },
  docs: async (c) => {
    const id = need(c.arg, "usage: dura agent docs <id>");
    const [docs, history] = await Promise.all([readDocs(id), Promise.all([docHistory(id, "agent"), docHistory(id, "soul")])]);
    if (c.json) return json({ docs, history });
    print([tableText(["doc", "lines", "sha256", "history"], [
      ["AGENT.md", String(docs.agent.lines), docs.agent.sha256, String(history[0].length)],
      ["SOUL.md", String(docs.soul.lines), docs.soul.sha256, String(history[1].length)],
    ]), paint("dim", "dura agent edit-doc <id> agent|soul")].join("\n"));
  },
  "edit-doc": async (c) => {
    const id = need(c.arg, "usage: dura agent edit-doc <id> agent|soul [--file path]");
    const doc = c.rest[1];
    if (doc !== "agent" && doc !== "soul") fail("usage: dura agent edit-doc <id> agent|soul [--file path]", 2);
    const files = await readAgent(id);
    if (!files) fail("unknown agent: " + id, 4);
    let text: string;
    const file = flag(c.parsed, "file");
    if (file) text = await readFile(file, "utf8");
    else if (interactive()) {
      const dir = await mkdtemp(resolve(tmpdir(), "dura-doc-"));
      const path = resolve(dir, doc === "agent" ? "AGENT.md" : "SOUL.md");
      await writeFile(path, doc === "agent" ? files.agentMd : files.soulMd, { mode: 0o600 });
      const code = await runAttached(process.env.VISUAL ?? process.env.EDITOR ?? "vi", [path]);
      if (code !== 0) throw new Error("editor exited " + code);
      text = await readFile(path, "utf8");
      await rm(dir, { recursive: true, force: true });
    } else {
      text = await new Promise<string>((done) => {
        let body = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => (body += String(chunk)));
        process.stdin.on("end", () => done(body));
      });
    }
    const result = await writeAgentDoc({ agentId: id, doc, mode: has(c.parsed, "append") ? "append" : "replace", content: text, caller: "cli" });
    print(paint("green", "wrote") + " " + (doc === "agent" ? "AGENT.md" : "SOUL.md") + " · " + result.lines + " lines · " + result.rebound + " threads rebound");
  },
  "restore-doc": async (c) => {
    const id = need(c.arg, "usage: dura agent restore-doc <id> agent|soul <timestamp>");
    const doc = c.rest[1];
    const stamp = c.rest[2];
    if ((doc !== "agent" && doc !== "soul") || !stamp) fail("usage: dura agent restore-doc <id> agent|soul <timestamp>", 2);
    print(paint("green", "restored") + " " + (await restoreDoc(id, doc, stamp)).lines + " lines");
  },
  suggest: async (c) => {
    const id = need(c.arg, "usage: dura agent suggest <id>");
    const files = await readAgent(id);
    if (!files) fail("unknown agent: " + id, 4);
    print(await suggestResponsibility(files.soulMd));
  },
});

async function toggleAgent(c: Ctx, enabled: boolean): Promise<void> {
  const id = need(c.arg, "usage: dura agent " + (enabled ? "enable" : "disable") + " <id>");
  await setEnabled(id, enabled, "cli");
  print(id + " " + (enabled ? "enabled" : "disabled"));
}

async function createInteractive(c: Ctx): Promise<void> {
  const parsed = c.parsed;
  const labels = await useBotRegistry();
  const config = await readConfig({ fresh: true });
  if (labels.length === 0) fail("no Telegram bot configured; run dura init step 3 or dura bot add", 4);
  const name = flag(parsed, "name") ?? (await ask("Agent name"));
  if (!name.trim()) fail("an agent needs a name", 2);
  let bot = flag(parsed, "bot");
  if (!bot) {
    if (!interactive() && labels.length > 1) fail("several bots are configured; pass --bot with one of: " + labels.join(", "), 2);
    bot = labels.length === 1 ? labels[0] : await choose("Which Telegram bot?", labels.map((label) => ({ label: "@" + label, value: label })));
  }
  if (!bot || !labels.includes(bot)) fail("unknown bot: " + (bot ?? "(none)") + "; available: " + labels.join(", "), 4);
  const responsibility = flag(parsed, "responsibility") ?? (interactive() ? await ask("Responsibility (one line, optional)", "") : "");
  const explicitModel = flag(parsed, "model");
  const explicitProvider = flag(parsed, "provider");
  const { provider, modelId } = explicitProvider && explicitModel
    ? { provider: explicitProvider, modelId: explicitModel }
    : explicitModel
      ? { provider: explicitProvider ?? config.models.default.provider, modelId: explicitModel }
      : config.models.default;
  const tools = splitList(flag(parsed, "tools")) ?? config.defaults.tools;
  const permissions = (flag(parsed, "permissions") ?? config.defaults.permissions) as "standard" | "custom" | "full";
  const cwd = flag(parsed, "cwd") ?? defaultCwd(config);
  const agentMd = flag(parsed, "agent-doc") ? await readFile(flag(parsed, "agent-doc") ?? "", "utf8") : undefined;
  const soulMd = flag(parsed, "soul-doc") ? await readFile(flag(parsed, "soul-doc") ?? "", "utf8") : undefined;
  if (!has(parsed, "yes")) {
    print([
      "",
      paint("bold", "New agent"),
      "name        " + name + " (" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-") + ")",
      "bot         " + bot,
      "model       " + provider + "/" + modelId,
      "tools       " + tools.length + " (" + tools.slice(0, 8).join(", ") + (tools.length > 8 ? ", …" : "") + ")",
      "permissions " + permissions + " · cwd " + cwd,
    ].join("\n"));
    if (!(await confirm("Create it?", true))) return;
  }
  const files = await createAgent({ name, telegramBot: bot, responsibility: responsibility || undefined, provider, modelId, tools, permissions, cwd, agentMd, soulMd, caller: "cli" });
  // An unpaired agent is a real outcome: all bots may already belong to someone, and "on bot default"
  // names a bot that does not exist.
  out(c, files.record, (record) => [paint("green", "created") + " " + record.id + (bot ? " on bot " + bot : " (no bot yet; unpaired)"), ...(bot ? ["chat: message @" + bot] : [])]);
}
