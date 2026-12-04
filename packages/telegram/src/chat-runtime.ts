import { context, harnessInstance } from "../../core/src/harness.ts";
import { shortAge } from "../../core/src/format.ts";
import { progressLine } from "../../core/src/progress.ts";
import { sleepBackoff } from "../../core/src/retry.ts";
import { openEventStream } from "../../core/src/stream.ts";
import { errorFields, log } from "../../core/src/logger.ts";
import { sessionBusy, transcript } from "../../core/src/sessions.ts";
import { readArtifact } from "../../core/src/artifacts.ts";
import type { WireFrame, WireMsg } from "../../core/src/wire.ts";

/**
 * The chat runtime both transports share: the run lifecycle, the boot retry and the bot IPC a CLI reads.
 *
 * Everything a person can see stays in the transport — escaping, markup, message limits, button shape, how an
 * answer is rendered, whether there is a typing indicator or delivery recovery. This module never builds a
 * user-visible string; it asks the transport for the text of a bubble and calls it back.
 *
 * It lives in the Telegram package because that transport owns the superset of the lifecycle (typing plus
 * delivery recovery plus restart notices); Discord supplies the same hooks without those capabilities, so
 * nothing here runs for Discord that Discord did not already do.
 */

/** How long a wait for a run to end lasts before the status says so and keeps waiting. */
const RUN_CHECKPOINT_MS = 10 * 60_000;
/** How long a placed prompt may take to turn into a busy thread before delivery stops waiting for it. */
const RUN_START_GRACE_MS = 15_000;

/** What the status bubble shows right now. */
export type RunState = { thinking: string; phase: string | null; lines: string[] };

/** Say that a long run is still running, without changing what the bubble already shows. */
export type Checkpoint = (elapsedMs: number) => void;

/** How a wait ended: settled (with the run's verdict) or failed with the words to show for it. */
export type RunEnd = { ok: true; unanswered: boolean } | { ok: false; message: string };

export type RunTrace = { frame: (frame: WireFrame) => void; checkpoint: Checkpoint; stop: () => void };

/**
 * The status message while a run is in flight: the thought, then the calls, in one edited message.
 *
 * It is edited rather than sent per call: a burst of notifications for twenty `read`s is noise the owner has to
 * scroll past. Three calls is the window — the latest answers "what is it doing now", older ones have left the
 * interesting part of the run — and a call id already seen is skipped, because every frame carries the whole
 * trace. The floor between two edits is the transport's rate limit.
 */
export function createRunTrace(input: {
  intervalMs: number;
  /** The transport's punctuation between a tool and its summary: Telegram colon, Discord dot. */
  separator: string;
  /** How much of a tool summary fits: Discord caps the line, Telegram does not. */
  summaryLimit?: number;
  paint: (state: RunState) => string;
  edit: (text: string) => Promise<void>;
}): RunTrace {
  const seenCalls = new Set<string>();
  const lines: string[] = [];
  let thinking = "";
  let phase: string | null = null;
  let lastStatusAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const paint = (force: boolean): void => {
    const now = Date.now();
    const wait = input.intervalMs - (now - lastStatusAt);
    if (!force && wait > 0) {
      // Coalescing keeps the newest state instead of a burst of edits the surface would reject.
      timer ??= setTimeout(() => {
        timer = undefined;
        paint(false);
      }, wait);
      return;
    }
    lastStatusAt = now;
    void input.edit(input.paint({ thinking, phase, lines }));
  };

  return {
    frame: (frame) => {
      if (frame.type !== "activity") return;
      const activity = frame.activity;
      thinking = activity.thinking ?? "";
      phase = activity.phase;
      for (const call of activity.calls) {
        if (seenCalls.has(call.callId)) continue;
        seenCalls.add(call.callId);
        if (call.status === "done") continue;
        const summary = input.summaryLimit === undefined ? call.summary : (call.summary ?? "").slice(0, input.summaryLimit);
        lines.push(progressLine(call.name, summary, input.separator));
        if (lines.length > 3) lines.shift();
      }
      paint(false);
    },
    checkpoint: (elapsedMs) => {
      lines.push("still running · " + shortAge(elapsedMs));
      if (lines.length > 3) lines.shift();
      paint(true);
    },
    stop: () => {
      // A coalesced edit still pending would land after the answer and wipe it.
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** Subscribe to the run's activity frames; a conversation that cannot be watched is not a failed run. */
export async function openTrace(
  sessionId: string,
  frame: (frame: WireFrame) => void,
  logKey: string,
): Promise<(() => Promise<void>) | undefined> {
  try {
    const conversation = await harnessInstance().conversation(Number(sessionId) as never, context);
    if (!conversation) return undefined;
    const stream = await openEventStream(harnessInstance(), conversation.id, context, frame);
    return stream.stop;
  } catch (error) {
    log.debug(logKey + ".stream_unavailable", { sessionId, ...errorFields(error) });
    return undefined;
  }
}

export type RunTurn = {
  sessionId: string;
  intervalMs: number;
  separator: string;
  summaryLimit?: number;
  paint: (state: RunState) => string;
  edit: (text: string) => Promise<void>;
  logKey: string;
  /** Persist the promise to answer, before anything starts watching the run. */
  begin?: () => Promise<void>;
  /** Start the working indicator the transport shows while the run is in flight; returns its stop. */
  working?: () => () => void;
  /** Wait for the run to end, in the transport's own terms. */
  wait: (checkpoint: Checkpoint) => Promise<RunEnd>;
};

/**
 * Paint a run, wait for it to end, stop painting, then hand the bubble to delivery.
 *
 * The order is the point: the pending record and the working indicator exist before the stream does, and every
 * indicator stops first, so neither a stale edit nor a stray "typing…" survives the answer.
 */
export async function runTurn(input: RunTurn): Promise<RunEnd> {
  const trace = createRunTrace(input);
  let stopWorking: (() => void) | undefined;
  let stopStream: (() => Promise<void>) | undefined;
  try {
    await input.begin?.();
    stopWorking = input.working?.();
    stopStream = await openTrace(input.sessionId, trace.frame, input.logKey);
    return await input.wait(trace.checkpoint);
  } finally {
    trace.stop();
    stopWorking?.();
    await stopStream?.().catch(() => undefined);
  }
}

/**
 * Wait for a run to start, then for it to end, by the conversation's own busy/idle signal.
 *
 * That signal is the only one used, because the submission is not trustworthy here: a follow-up placed into a
 * turn that ended through the question tool settles immediately with the previous verdict, and trusting that
 * reported "finished" for a run that had not begun — the answer was then delivered as "(no answer)" while the
 * turn was still working. Waits in checkpoints so a long run keeps its card honest instead of being abandoned.
 */
export async function awaitIdle(input: { sessionId: string; before: number; assumeStarted?: boolean; checkpoint?: Checkpoint }): Promise<void> {
  if (!input.assumeStarted && !(await waitForStart(input.sessionId, input.before))) return;
  const started = Date.now();
  for (;;) {
    const conversation = await harnessInstance().conversation(Number(input.sessionId) as never, context);
    if (!conversation) return;
    const idle = conversation.waitForIdle(context).then(() => "idle" as const, () => "idle" as const);
    const slice = new Promise<"slice">((resolve) => {
      const timer = setTimeout(() => resolve("slice"), RUN_CHECKPOINT_MS);
      timer.unref();
    });
    if ((await Promise.race([idle, slice])) === "idle") return;
    input.checkpoint?.(Date.now() - started);
  }
}

/**
 * Has the turn begun?
 *
 * A prompt is placed a moment before the run picks it up, so one probe answers "idle" for work that is about
 * to start. Polls until the thread is busy, exits early once an answer is in the transcript, and gives up
 * after the grace window rather than blocking the delivery of whatever exists.
 */
export async function waitForStart(sessionId: string, before: number): Promise<boolean> {
  const deadline = Date.now() + RUN_START_GRACE_MS;
  for (;;) {
    if (await sessionBusy(sessionId)) return true;
    const entries = await transcript(sessionId);
    const fresh = entries.length >= before ? entries.slice(before) : entries;
    if (fresh.some((entry) => entry.role === "assistant" && entry.kind !== "chat.question" && entry.text.trim().length > 0)) return false;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** Wait for the submission to settle, with a hard cap, for the transport that follows it instead of idle. */
export async function awaitSubmission(submissionId: string): Promise<{ unanswered: boolean }> {
  const record = await harnessInstance().submission(Number(submissionId) as never, context);
  if (!record) throw new Error("the submission disappeared");
  const settled = await Promise.race([
    record.wait(context),
    new Promise<never>((_done, reject) =>
      setTimeout(() => reject(new Error("the run did not settle within 30 minutes")), 30 * 60_000),
    ),
  ]);
  return { unanswered: (settled as { status?: unknown }).status === "unanswered" };
}

/**
 * The fresh entries of a run: its question, its answer, and everything a delivery may attach.
 *
 * `clamp` keeps a compacted conversation usable: when the transcript is shorter than the index written before
 * the run, the whole transcript is the candidate set rather than nothing at all. `answerExcludesQuestions` is
 * the one difference between the transports.
 */
export function outcomeOf(
  entries: WireMsg[],
  before: number,
  options: { answerExcludesQuestions?: boolean; clamp?: boolean } = {},
): { question?: WireMsg; answer?: WireMsg; fresh: WireMsg[] } {
  const fresh = options.clamp === false || entries.length >= before ? entries.slice(before) : entries;
  const question = [...fresh].reverse().find((entry) => entry.kind === "chat.question");
  const answer = [...fresh]
    .reverse()
    .find((entry) => entry.role === "assistant" && (options.answerExcludesQuestions ? entry.kind !== "chat.question" : true) && entry.text.trim().length > 0);
  return { ...(question ? { question } : {}), ...(answer ? { answer } : {}), fresh };
}

/** One file a run attached, with its bytes when the store still has them. */
export type RunArtifact = { artifact: NonNullable<WireMsg["artifacts"]>[number]; bytes?: Buffer };

/**
 * The files a run attached, in transcript order.
 *
 * readArtifact(conversationId, artifactId): the entry id is NOT the conversation id, and passing it looked in a
 * directory that never exists, so every file was dropped without a word. A missing file comes back without
 * bytes so each transport decides whether that is worth a warning.
 */
export async function readArtifacts(conversationId: string | number, entries: WireMsg[]): Promise<RunArtifact[]> {
  const files: RunArtifact[] = [];
  for (const entry of entries) {
    for (const artifact of entry.artifacts ?? []) {
      const bytes = await readArtifact(String(conversationId), artifact.id);
      files.push(bytes ? { artifact, bytes } : { artifact });
    }
  }
  return files;
}

/**
 * Retry the first connection of one bot with backoff until it is up.
 *
 * Only the boot path uses this: the direct connect stays fail-fast so a bad token is named instead of hanging,
 * and each transport keeps its own reconnect loop once the session exists. This covers the window where the
 * machine's network is not up yet.
 */
export async function retryStart(input: {
  label: string;
  logKey: string;
  stopping: () => boolean;
  up: () => boolean;
  /** Resolves true when the bot is up, false when the attempt failed in a way worth retrying. */
  start: () => Promise<boolean>;
  /** A rejection that must not be retried, such as a refused token. */
  fatal?: (error: unknown) => boolean;
  /** What a transport owes its chats once its bot is finally up. */
  onUp?: () => Promise<void>;
}): Promise<void> {
  let attempt = 0;
  while (!input.stopping() && !input.up()) {
    attempt += 1;
    await sleepBackoff(attempt, { capMs: 30_000 });
    if (input.stopping()) return;
    try {
      if (!(await input.start())) {
        log.warn(input.logKey + ".bot_retry", { label: input.label, attempt });
        continue;
      }
    } catch (error) {
      const fatal = input.fatal ? input.fatal(error) : true;
      log.warn(input.logKey + ".bot_retry", { label: input.label, attempt, fatal, ...errorFields(error) });
      if (fatal) return;
      continue;
    }
    log.info(input.logKey + ".bot_retried", { label: input.label, attempt });
    await input.onUp?.();
    return;
  }
}

export type BotMethods = Record<string, (params: Record<string, unknown>, connection: never) => Promise<unknown>>;

/**
 * The seven bot methods every transport registers, so the CLI reads one contract on both platforms.
 *
 * Each hook does the transport's own work — Telegram starts a poller, Discord starts a gateway. Only the
 * parameter reading and the shape of the answer are shared.
 */
export function botsMethods(input: {
  /** The registry without tokens, as an owner-facing read shows it. */
  publicView: () => object;
  status: () => Promise<Record<string, unknown>>;
  add: (params: Record<string, unknown>) => Promise<unknown>;
  remove: (label: string) => Promise<unknown>;
  setDefault: (label: string) => Promise<void>;
  enable: (label: string) => Promise<void>;
  disable: (label: string) => Promise<void>;
  test: (params: Record<string, unknown>) => Promise<unknown>;
}): BotMethods {
  const label = (params: Record<string, unknown>): string => String(params.label ?? "");
  return {
    "bots.list": async () => ({ ...input.publicView(), status: await input.status() }),
    "bots.add": async (params) => input.add(params),
    "bots.remove": async (params) => input.remove(label(params)),
    "bots.default": async (params) => {
      await input.setDefault(label(params));
      return input.publicView();
    },
    "bots.enable": async (params) => {
      await input.enable(label(params));
      return input.publicView();
    },
    "bots.disable": async (params) => {
      await input.disable(label(params));
      return input.publicView();
    },
    "bots.test": async (params) => input.test(params),
  };
}
