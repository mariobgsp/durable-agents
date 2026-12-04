import assert from "node:assert/strict";
import { scenario } from "../harness.mjs";

export default scenario("telegram-question", {
  script: [{ toolCall: { name: "question", arguments: { text: "Pick a fruit", options: ["Apple", "Banana"] } } }],
  agents: [{ id: "helper", name: "Helper" }],
}, async (h) => {
  h.text("main", 100, "ask me");
  const question = await h.waitFor(
    () => h.fake.sent("main").find((entry) => entry.text.includes("Pick a fruit")),
    25_000,
    "the question message",
  );
  assert.ok(question.replyMarkup?.inline_keyboard?.length > 0, "the question carries option buttons");
  const sessions = await h.client.request("sessions.list");
  const sessionId = sessions[0].id;

  h.fake.inject("main", {
    update_id: 500,
    callback_query: {
      id: "callback-1",
      from: { id: 100, is_bot: false, username: "owner" },
      message: {
        message_id: question.messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 100, type: "private" },
        text: "Pick a fruit",
      },
      data: "q:" + sessionId + ":0",
    },
  });

  await h.waitFor(async () => {
    const transcript = await h.client.request("sessions.transcript", { id: sessionId });
    return transcript.some((entry) => entry.role === "user" && entry.text === "Apple");
  }, 20_000, "the option submitted as a user message");
});
