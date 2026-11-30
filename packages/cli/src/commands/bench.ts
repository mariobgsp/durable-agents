import { resolve } from "node:path";
import { type Parsed, flag, has } from "../args.ts";
import { runAttached } from "../exec.ts";
import { json, print } from "../output.ts";

/** The benchmark is maintained as a script so it can run without the CLI's own imports. */
export async function runBench(parsed: Parsed): Promise<void> {
  const script = resolve(import.meta.dirname, "../../../../scripts/bench/five-agents.mjs");
  const args = [script, ...(has(parsed, "json") ? ["--json"] : []), ...(flag(parsed, "out") ? ["--out", flag(parsed, "out") ?? ""] : [])];
  if (has(parsed, "json")) json({ script, args: args.slice(1) });
  else print("running five-agent benchmark…");
  // runAttached rejects on spawn failure and resolves -1 on signal death;
  // both used to reach process.exit as 255, the old default was 1.
  const code = await runAttached(process.execPath, args).catch(() => 1);
  process.exit(code < 0 ? 1 : code);
}
