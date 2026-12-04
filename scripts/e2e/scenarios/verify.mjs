import assert from "node:assert/strict";
import { scenario } from "../harness.mjs";

export default scenario("verify", {
  script: [{ text: "OK" }, { text: "I am alive." }],
  agents: [{ id: "helper", name: "Helper" }],
}, async (h) => {
  const result = await h.client.request("verify.run", { agentPing: true }, 120_000);
  const failed = result.checks.filter((check) => check.required && !check.ok);
  assert.deepEqual(failed.map((check) => check.name), [], "no required check failed");
  const names = result.checks.map((check) => check.name);
  for (const required of ["home-writable", "config-mode", "provider-completion", "agents", "ipc-socket", "no-tcp-listener", "sqlite", "agent-ping"]) {
    assert.ok(names.includes(required), required + " ran");
  }
  assert.equal(result.ok, true);
});
