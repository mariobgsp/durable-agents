import assert from "node:assert/strict";
import { sleep, scenario } from "../harness.mjs";

export default scenario("discord-tool", {
  platform: "discord",
  script: [
    { toolCall: { name: "discord", arguments: { action: "create_thread", channelId: "c1", name: "Agent thread" } } },
    { text: "Created it." },
  ],
}, async (h) => {
  await h.waitFor(() => h.fake.identifyCount("main") > 0, 20_000, "Discord gateway identify");
  await sleep(300);
  h.discordDM("main", "make a thread");
  await h.waitFor(() => h.fake.threads("main").find((thread) => thread.name === "Agent thread"), 20_000, "agent-created thread");
  await h.waitFor(() => h.fake.edits("main").find((message) => message.content.includes("Created it.")), 20_000, "the agent answer");
});
