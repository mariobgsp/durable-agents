import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { startHarness } from "../harness.mjs";

/** Age one stored thread, then restart so the aged row is what the daemon reads. */
async function patchSession(h, id, patch) {
  await h.ageSession(id, patch);
  await h.restart();
  await h.settle();
}

export default {
  name: "retention",
  async run() {
    // The boot sweep is held back, then the window is lowered at runtime: the scenario tests the
    // command, not the sweep that a restart happens to perform first.
    const h = await startHarness({
      script: [{ text: "Retention keeps this context in memory." }],
      agents: [{ id: "helper", name: "Helper" }],
      storage: { pruneAfterDays: 3650, purgeAfterDays: 3650 },
    });
    try {
      h.text("main", 100, "please keep this context");
      await h.waitFor(() => h.fake.edits("main").find((entry) => entry.text.includes("Retention keeps")), 25_000, "the answer");
      const sessions = await h.client.request("sessions.list");
      const session = sessions[0];
      await patchSession(h, session.id, { updatedAt: Date.now() - 5 * 86_400_000 });
      await h.client.request("config.set", { patch: { storage: { pruneAfterDays: 3, purgeAfterDays: 3650 } } });

      const first = await h.client.request("retention.run", {}, 120_000);
      assert.ok(first.pruned >= 1, "retention soft-pruned the thread");
      const hidden = (await h.client.request("sessions.list", { includeDeleted: true })).find((entry) => entry.id === session.id);
      assert.ok(hidden?.deletedAt, "the thread is soft-deleted");
      const memory = await readFile(resolve(h.home, "agents", "helper", "MEMORY.md"), "utf8");
      assert.ok(memory.includes("Pruned 1 thread(s)"), "one summary was written, not one note");
      assert.ok(memory.includes("please keep this context"), "the summary carries the last request");

      // Age the tombstone past the purge window: the rows and record go, the export stays.
      await patchSession(h, session.id, { deletedAt: Date.now() - 5 * 86_400_000, archivedNoteAt: Date.now() - 5 * 86_400_000 });
      await h.client.request("config.set", { patch: { storage: { pruneAfterDays: 3, purgeAfterDays: 3 } } });
      const second = await h.client.request("retention.run", {}, 120_000);
      assert.ok(second.purged >= 1, "retention purged the tombstoned thread");
      const gone = (await h.client.request("sessions.list", { includeDeleted: true })).some((entry) => entry.id === session.id);
      assert.equal(gone, false, "the record is gone");
      await readFile(resolve(h.home, "exports", session.id + ".json"), "utf8");
    } finally {
      await h.stop();
    }
  },
};
