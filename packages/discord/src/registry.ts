import { maskSecret, validBotLabel } from "../../core/src/bot-shared.ts";
import { discordBotsPath } from "../../core/src/paths.ts";
import { createBotRegistry, type BotFile } from "../../telegram/src/bot-store.ts";

/**
 * The Discord bot registry. A token is the only secret here; every public read masks it.
 *
 * Unlike Telegram, a Discord bot is a connection to the fleet, not an agent's private bot. The optional
 * defaultAgent is where DMs and unbound threads go; a thread can override it with /agent. The file itself
 * comes from the shared store.
 */
export type DiscordBotRecord = {
  label: string;
  token: string;
  applicationId: string;
  botId: string;
  username: string;
  enabled: boolean;
  defaultAgent?: string;
};

export type DiscordRegistry = BotFile<DiscordBotRecord>;

export class DiscordRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscordRegistryError";
  }
}

const store = createBotRegistry<DiscordBotRecord>({
  path: discordBotsPath,
  error: (message) => new DiscordRegistryError(message),
  parse: (bot) =>
    typeof bot.label === "string" &&
    typeof bot.token === "string" &&
    typeof bot.applicationId === "string" &&
    typeof bot.botId === "string" &&
    typeof bot.username === "string"
      ? {
          label: bot.label,
          token: bot.token,
          applicationId: bot.applicationId,
          botId: bot.botId,
          username: bot.username,
          enabled: bot.enabled !== false,
          ...(typeof bot.defaultAgent === "string" ? { defaultAgent: bot.defaultAgent } : {}),
        }
      : undefined,
});

export function validDiscordLabel(label: string): boolean {
  return validBotLabel(label);
}

export function maskDiscordToken(token: string): string {
  return maskSecret(token, 5, 12);
}

export const loadDiscordRegistry = store.load;

export const saveDiscordRegistry = store.save;

export const discordBotByLabel = store.byLabel;

export const defaultDiscordBot = store.primary;

export const addDiscordBot = store.add;

export const removeDiscordBot = store.remove;

export const setDefaultDiscordBot = store.setDefault;

export const setDiscordBotEnabled = store.setEnabled;

export async function setDiscordBotDefaultAgent(label: string, agentId: string | null): Promise<DiscordRegistry> {
  return store.update(label, (bot) => {
    if (agentId) bot.defaultAgent = agentId;
    else delete bot.defaultAgent;
  });
}

export async function updateDiscordBotIdentity(
  label: string,
  identity: { applicationId: string; botId: string; username: string },
): Promise<DiscordRegistry> {
  return store.update(label, (bot) => {
    bot.applicationId = identity.applicationId;
    bot.botId = identity.botId;
    bot.username = identity.username;
  });
}

export function publicDiscordRegistry(registry: DiscordRegistry): Omit<DiscordRegistry, "bots"> & {
  bots: Omit<DiscordBotRecord, "token">[];
} {
  return {
    version: 1,
    default: registry.default,
    bots: registry.bots.map((bot) => ({
      label: bot.label,
      applicationId: bot.applicationId,
      botId: bot.botId,
      username: bot.username,
      enabled: bot.enabled,
      ...(bot.defaultAgent ? { defaultAgent: bot.defaultAgent } : {}),
    })),
  };
}
