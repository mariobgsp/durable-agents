import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { type Parsed, has } from "../args.ts";
import { fail, json, paint, print } from "../output.ts";
import { command } from "../harness.ts";
import { confirm, interactive } from "../prompts.ts";
import { sudoPath } from "../../../core/src/paths.ts";
import { detectMaintenance, resolveBinary, sudoersContent, type Maintenance, type MaintenanceCommands, type SudoMode } from "../../../core/src/platform.ts";
import { readSudoConfig, saveSudoConfig, type SudoConfig } from "../../../core/src/sudo.ts";

/**
 * dura sudo install, uninstall, status.
 *
 * The installer is the owner's consent to the capability: it prints the exact sudoers content, asks, writes
 * it with sudo, validates with visudo, and probes the result before recording it in sudo.json. The daemon
 * never edits sudoers; the tool only runs the commands recorded here.
 */

type RunResult = { code: number; text: string };

function runSudo(sudo: string, args: string[], options: { inherit?: boolean; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((done) => {
    const child = options.inherit ? spawn(sudo, args, { stdio: "inherit" }) : spawn(sudo, args, { stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout?.on("data", (chunk) => (text += String(chunk)));
    child.stderr?.on("data", (chunk) => (text += String(chunk)));
    child.on("error", (error) => done({ code: 127, text: error.message }));
    child.on("exit", (code) => done({ code: code ?? 1, text: text.trim() }));
    if (options.timeoutMs !== undefined) {
      const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs);
      timer.unref();
    }
  });
}

/** sudo tee: the content goes through stdin, so no shell sees it and no coreutils install is required. */
function runSudoInput(sudo: string, args: string[], input: string, timeoutMs = 120_000): Promise<RunResult> {
  return new Promise((done) => {
    const child = spawn(sudo, args, { stdio: ["pipe", "ignore", "inherit"] });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    timer.unref();
    child.on("error", (error) => done({ code: 127, text: error.message }));
    child.on("exit", (code) => {
      clearTimeout(timer);
      done({ code: code ?? 1, text: "" });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

function describe(detected: Maintenance): string {
  const os = detected.os.prettyName || detected.os.id || "Linux";
  return "Detected " + os + " (" + detected.manager + ")" + (detected.systemd ? " · systemd" : " · no systemd") + (detected.atomic ? " · atomic" : "");
}

function commandsText(commands: MaintenanceCommands): string[] {
  const quote = (argument: string): string => (/^[A-Za-z0-9_./:=@%+-]+$/.test(argument) ? argument : JSON.stringify(argument));
  return (["update", "cleanup", "memory"] as const).flatMap((action) => [paint("bold", action) + (commands[action].length === 0 ? " (unavailable)" : ""), ...commands[action].map((line) => "  " + line.map(quote).join(" "))]);
}

async function chooseMode(parsed: Parsed): Promise<SudoMode> {
  const root = has(parsed, "root");
  const fixed = has(parsed, "fixed");
  if (root && fixed) fail("choose one of --root or --fixed", 2);
  if (root) return "root";
  if (fixed) return "fixed";
  if (!interactive()) return "fixed";
  return (await confirm("Allow arbitrary root commands too (the run action)?", false)) ? "root" : "fixed";
}

export const runSudoCommand = command("status", "usage: dura sudo <install|uninstall|status> [--root|--fixed] [--yes] [--json]", {
  install: async ({ parsed }) => {
    if (typeof process.getuid === "function" && process.getuid() === 0) fail("Run this command as the account that runs the daemon, not as root; it will ask for your sudo password.", 4);
    const mode = await chooseMode(parsed);
    const detected = await detectMaintenance();
    const user = userInfo().username;
    print([describe(detected), paint("dim", "user " + user + " · cache " + (detected.cachePaths.join(", ") || "none")), ...commandsText(detected.commands)].join("\n"));
    if (detected.unsupported.length > 0) print(paint("dim", "notes: " + detected.unsupported.join(" ")));
    if (mode === "fixed" && detected.commands.update.length + detected.commands.cleanup.length + detected.commands.memory.length === 0) {
      fail("No maintenance commands were detected on this host. Re-run with --root for arbitrary commands, or add rules manually.", 4);
    }
    let content: string;
    try {
      content = sudoersContent(user, detected.commands, mode);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error), 1);
      return;
    }
    print(["", paint("dim", "Will write /etc/sudoers.d/dura-agents:"), content.trimEnd(), ""].join("\n"));
    if (!has(parsed, "yes")) {
      if (!interactive()) fail("stdin is not a terminal; re-run with --yes to install the rule printed above.", 4);
      if (!(await confirm("Install this sudoers rule?", false))) return print("cancelled");
    }
    const sudo = await resolveBinary("sudo");
    if (!sudo) fail("sudo is not installed", 1);
    const [tee, chmod, chown, visudo] = await Promise.all([resolveBinary("tee"), resolveBinary("chmod"), resolveBinary("chown"), resolveBinary("visudo")]);
    if (!tee || !chmod || !chown) fail("tee, chmod and chown are required to install the rule", 1);
    if (!visudo) fail("visudo is not on PATH; install sudo", 1);
    const target = "/etc/sudoers.d/dura-agents";
    if ((await runSudoInput(sudo, [tee, target], content)).code !== 0) fail("could not write " + target, 1);
    if ((await runSudo(sudo, [chmod, "0440", target], { inherit: true, timeoutMs: 30_000 })).code !== 0) fail("could not set 0440 on " + target, 1);
    if ((await runSudo(sudo, [chown, "root:root", target], { inherit: true, timeoutMs: 30_000 })).code !== 0) fail("could not set root:root on " + target, 1);
    if ((await runSudo(sudo, [visudo, "-cf", target], { inherit: true, timeoutMs: 60_000 })).code !== 0) {
      const remover = await resolveBinary("rm");
      if (remover) await runSudo(sudo, [remover, "-f", target], { inherit: true, timeoutMs: 30_000 });
      fail("visudo rejected the rule; the file was removed", 1);
    }
    const probe: string[] | undefined = mode === "root" ? [detected.tools.truePath ?? "/usr/bin/true"] : detected.commands.memory[0];
    let probeText = "skipped (no safe probe command)";
    if (probe) {
      // Clear any cached sudo timestamp first, so the probe proves the NOPASSWD rule, not a just-entered password.
      await runSudo(sudo, ["-k"], { timeoutMs: 5_000 });
      const result = await runSudo(sudo, ["-n", ...probe], { timeoutMs: 60_000 });
      if (result.code !== 0) {
        fail("The rule is installed but is not effective.\n" + (result.text || "sudo still asks for a password.") + "\nEnsure /etc/sudoers contains: @includedir /etc/sudoers.d\nThen run: dura sudo status", 1);
      }
      probeText = "ok";
    } else {
      print(paint("yellow", "warning: no safe probe command; the first action will verify the rule."));
    }
    const config: SudoConfig = {
      version: 1,
      mode,
      installedAt: Date.now(),
      user,
      os: { id: detected.os.id, name: detected.os.prettyName || detected.os.name, versionId: detected.os.versionId, family: detected.os.family },
      manager: detected.manager,
      probe: probe ?? [],
      cachePaths: detected.cachePaths,
      commands: detected.commands,
    };
    await saveSudoConfig(config);
    print(["", paint("green", "installed") + " /etc/sudoers.d/dura-agents · " + mode + " mode · probe " + probeText, "The agent asks before every use. Remove with: dura sudo uninstall"].join("\n"));
  },
  uninstall: async ({ parsed }) => {
    if (!has(parsed, "yes")) {
      if (!interactive()) fail("stdin is not a terminal; re-run with --yes", 4);
      if (!(await confirm("Remove /etc/sudoers.d/dura-agents and the sudo record?", false))) return print("cancelled");
    }
    const sudo = await resolveBinary("sudo");
    if (!sudo) fail("sudo is not installed", 1);
    const remover = await resolveBinary("rm");
    if (!remover) fail("rm is not on PATH", 1);
    if ((await runSudo(sudo, [remover, "-f", "/etc/sudoers.d/dura-agents"], { inherit: true, timeoutMs: 60_000 })).code !== 0) fail("could not remove /etc/sudoers.d/dura-agents", 1);
    await rm(sudoPath, { force: true });
    print("removed /etc/sudoers.d/dura-agents and " + sudoPath);
  },
  status: async ({ parsed, json: asJson }) => {
    const detected = await detectMaintenance();
    const config = await readSudoConfig();
    const sudo = await resolveBinary("sudo");
    let probe: { ok: boolean; detail: string } | undefined;
    if (config && sudo && config.probe.length > 0) {
      const result = await runSudo(sudo, ["-n", ...config.probe], { timeoutMs: 60_000 });
      probe = { ok: result.code === 0, detail: result.text || (result.code === 0 ? "ok" : "failed") };
    }
    const drift = config ? config.manager !== detected.manager || JSON.stringify(config.commands) !== JSON.stringify(detected.commands) : undefined;
    if (asJson) {
      return json({
        detected: { os: detected.os, manager: detected.manager, systemd: detected.systemd, atomic: detected.atomic, cachePaths: detected.cachePaths, commands: detected.commands, unsupported: detected.unsupported },
        config: config ?? null,
        probe: probe ?? null,
        drift: drift ?? null,
      });
    }
    const lines = [
      paint("bold", "Host"),
      "  os        " + (detected.os.prettyName || detected.os.id || "Linux") + " (" + detected.os.family + " " + detected.os.versionId + ")",
      "  manager   " + detected.manager + " · systemd " + (detected.systemd ? "yes" : "no") + (detected.atomic ? " · atomic" : ""),
      "  cache     " + (detected.cachePaths.join(", ") || "none"),
    ];
    if (!config) {
      lines.push("", "Privileged actions are not installed. Run: dura sudo install", ...commandsText(detected.commands));
    } else {
      lines.push("", paint("bold", "Installed"),
        "  mode      " + config.mode,
        "  when      " + new Date(config.installedAt).toISOString(),
        "  user      " + config.user,
        "  probe     " + (probe ? (probe.ok ? paint("green", "ok") : paint("red", "failed")) + " · " + probe.detail.slice(0, 200) : "not run"),
        "  drift     " + (drift ? paint("yellow", "host changed; re-run dura sudo install") : "none"),
        ...commandsText(config.commands));
    }
    if (detected.unsupported.length > 0) lines.push(paint("dim", "notes: " + detected.unsupported.join(" ")));
    print(lines.join("\n"));
  },
});
