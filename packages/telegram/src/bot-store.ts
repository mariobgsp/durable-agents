import { atomicWriteJson, validBotLabel } from "../../core/src/bot-shared.ts";
import { readJsonFile } from "../../core/src/store-utils.ts";

/**
 * The bot registry both transports keep: labels, tokens and identity in one 0600 JSON file.
 *
 * The record differs per transport (Telegram has no application id; Discord has one and a default agent), so
 * the record is a parameter while the file, its validation and its mutations are generated here once.
 */
export type BotEntry = { label: string; token: string; enabled: boolean };
export type BotFile<T> = { version: 1; default: string; bots: T[] };

export type BotRegistryStore<T extends BotEntry> = {
  load: () => Promise<BotFile<T>>;
  save: (file: BotFile<T>) => Promise<void>;
  byLabel: (file: BotFile<T>, label: string) => T | undefined;
  /** The default bot, or the first one when no default is set. */
  primary: (file: BotFile<T>) => T | undefined;
  add: (record: Omit<T, "enabled"> & { enabled?: boolean }) => Promise<BotFile<T>>;
  remove: (label: string) => Promise<BotFile<T>>;
  setDefault: (label: string) => Promise<BotFile<T>>;
  setEnabled: (label: string, enabled: boolean) => Promise<BotFile<T>>;
  /** Change one stored bot and write the file back. */
  update: (label: string, patch: (bot: T) => void) => Promise<BotFile<T>>;
};

export function createBotRegistry<T extends BotEntry>(input: {
  path: string;
  /** The error type this transport throws, so a caller can still catch a bad request. */
  error: (message: string) => Error;
  /** One stored record, or undefined when a half-written file cannot describe it. */
  parse: (raw: Record<string, unknown>) => T | undefined;
}): BotRegistryStore<T> {
  const load = async (): Promise<BotFile<T>> => {
    try {
      const parsed = (await readJsonFile(input.path, {})) as { default?: unknown; bots?: unknown };
      const bots = Array.isArray(parsed.bots)
        ? parsed.bots.flatMap((raw) => {
            const bot = raw && typeof raw === "object" ? input.parse(raw as Record<string, unknown>) : undefined;
            return bot ? [bot] : [];
          })
        : [];
      return { version: 1, default: typeof parsed.default === "string" ? parsed.default : "", bots };
    } catch {
      return { version: 1, default: "", bots: [] };
    }
  };
  const save = (file: BotFile<T>): Promise<void> => atomicWriteJson(input.path, file);
  const byLabel = (file: BotFile<T>, label: string): T | undefined => file.bots.find((bot) => bot.label === label);
  const present = async (label: string): Promise<BotFile<T>> => {
    const file = await load();
    if (!byLabel(file, label)) throw input.error("no bot labelled " + label);
    return file;
  };
  const update = async (label: string, patch: (bot: T) => void): Promise<BotFile<T>> => {
    const file = await present(label);
    const bot = byLabel(file, label);
    if (!bot) return file;
    patch(bot);
    await save(file);
    return file;
  };

  return {
    load,
    save,
    byLabel,
    update,
    primary: (file) => byLabel(file, file.default) ?? file.bots[0],
    async add(record) {
      const file = await load();
      if (!validBotLabel(record.label)) throw input.error("label must be lower-case letters, digits and dashes (max 32)");
      if (byLabel(file, record.label)) throw input.error("a bot labelled " + record.label + " already exists");
      if (file.bots.some((bot) => bot.token === record.token)) throw input.error("this token is already registered under another label");
      file.bots.push({ ...record, enabled: record.enabled ?? true } as T);
      if (!file.default) file.default = record.label;
      await save(file);
      return file;
    },
    async remove(label) {
      const file = await present(label);
      file.bots = file.bots.filter((bot) => bot.label !== label);
      if (file.default === label) file.default = file.bots[0]?.label ?? "";
      await save(file);
      return file;
    },
    async setDefault(label) {
      const file = await present(label);
      file.default = label;
      await save(file);
      return file;
    },
    setEnabled: (label, enabled) =>
      update(label, (bot) => {
        bot.enabled = enabled;
      }),
  };
}
