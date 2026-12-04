import { maskSecret, validBotLabel } from "../../core/src/bot-shared.ts";
import { telegramBotsPath } from "../../core/src/paths.ts";
import { createBotRegistry, type BotFile } from "./bot-store.ts";

/**
 * The bot registry: labels, tokens, identity. Tokens live only here (0600); every read path that
 * faces a person or a log masks them. Removing a bot that an agent still names is refused by the
 * admin service, not silently reassigned.
 *
 * The file, its validation and its mutations come from the shared store; this module keeps the
 * Telegram record and the vocabulary its callers already use.
 */
export type BotRecord = {
  label: string;
  token: string;
  botId: string;
  username: string;
  enabled: boolean;
};

export type BotRegistry = BotFile<BotRecord>;

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

const store = createBotRegistry<BotRecord>({
  path: telegramBotsPath,
  error: (message) => new RegistryError(message),
  parse: (bot) =>
    typeof bot.label === "string" && typeof bot.token === "string" && typeof bot.botId === "string" && typeof bot.username === "string"
      ? {
          label: bot.label,
          token: bot.token,
          botId: bot.botId,
          username: bot.username,
          // A record without the flag was written before it existed; it keeps its old, off, meaning.
          enabled: Boolean(bot.enabled),
        }
      : undefined,
});

export function validLabel(label: string): boolean {
  return validBotLabel(label);
}

export function maskToken(token: string): string {
  return maskSecret(token, 4, 10);
}

export const loadRegistry = store.load;

export const saveRegistry = store.save;

export const botByLabel = store.byLabel;

export const defaultBot = store.primary;

export const addBot = store.add;

export const removeBot = store.remove;

export const setDefaultBot = store.setDefault;

export const setBotEnabled = store.setEnabled;

/** The registry without tokens, for status output and IPC. */
export function publicRegistry(registry: BotRegistry): Omit<BotRegistry, "bots"> & {
  bots: Omit<BotRecord, "token">[];
} {
  return {
    version: 1,
    default: registry.default,
    bots: registry.bots.map((bot) => ({
      label: bot.label,
      botId: bot.botId,
      username: bot.username,
      enabled: bot.enabled,
    })),
  };
}
