import { type Parsed, has } from "./args.ts";
import { fail, json, print } from "./output.ts";
import { withDaemon } from "./client.ts";

/**
 * The one harness every command goes through: a command is a table of actions, and the harness turns the
 * typed words into one action's context.
 *
 * Behaviour lives in the action; the dispatch, the usage answer and the --json switch live here once, so no
 * command can answer differently for the same mistake.
 */
export type Ctx = {
  parsed: Parsed;
  /** The word after the action name: `dura group show alpha` -> "alpha". */
  arg: string | undefined;
  /** Positional after the action name, unreduced. */
  rest: string[];
  json: boolean;
};

export type Handler = (ctx: Ctx) => Promise<void>;

/** `dura <command> <action> [arg] [--flags]`: the action name picks the handler, anything else is usage. */
export function command(defaultAction: string, usage: string, actions: Record<string, Handler>) {
  return async (parsed: Parsed): Promise<void> => {
    const action = parsed.positional[0] ?? defaultAction;
    const handler = actions[action];
    if (!handler) fail(usage, 2);
    await handler({ parsed, arg: parsed.positional[1], rest: parsed.positional.slice(1), json: has(parsed, "json") });
  };
}

/** A command with no subcommand word: every positional is an argument, not an action name. */
export function only(handler: Handler) {
  return async (parsed: Parsed): Promise<void> =>
    handler({ parsed, arg: parsed.positional[0], rest: parsed.positional, json: has(parsed, "json") });
}

/**
 * The answer, one way only: the JSON shape under --json, else the human lines.
 *
 * A function is called only when the human lines are wanted, so an action can name the value once
 * (`out(c, await call(...), (x) => "…" + x.count)`) instead of holding a temporary for both answers.
 */
export function out<V>(ctx: Ctx, value: V, human: string | string[] | ((value: V) => string | string[])): void {
  if (ctx.json) return json(value);
  const text = typeof human === "function" ? human(value) : human;
  for (const line of typeof text === "string" ? [text] : text) print(line);
}

/** One daemon round-trip, closed after. A daemon that is down is the exit-3 failure every caller wants. */
export async function call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return withDaemon((client) => client.request<T>(method, params));
}

/** A required positional or flag, or the command's usage line with exit 2. */
export function need(value: string | undefined, usage: string): string {
  if (value === undefined || value === "") fail(usage, 2);
  return value;
}
