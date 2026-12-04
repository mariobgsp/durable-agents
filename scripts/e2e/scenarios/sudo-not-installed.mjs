import assert from "node:assert/strict";
import { scenario } from "../harness.mjs";

export default scenario("sudo-not-installed", {
  script: [
    { toolCall: { name: "sudo", arguments: { action: "cleanup" } } },
    { text: "not installed" },
  ],
  agents: [{ id: "helper", name: "Helper" }],
}, async (h) => {
  h.text("main", 100, "clean the caches");
  await h.waitFor(
    () =>
      h.fake.edits("main").find((entry) => entry.text.includes("not installed")) ??
      h.fake.sent("main").find((entry) => entry.text.includes("not installed")),
    25_000,
    "the not-installed answer",
  );
  assert.ok(
    !h.fake.sent("main").some((entry) => entry.text.includes("Clean system caches")),
    "no approval question is shown without an install",
  );
});
