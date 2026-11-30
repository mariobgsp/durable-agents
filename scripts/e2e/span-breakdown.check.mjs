#!/usr/bin/env node
/** Assert-based self-check for the wall-time span breakdown (no daemon needed). */
import { strict as assert } from "node:assert";
import { summarizeSpans } from "./harness.mjs";

// Empty input: no spans, no categories.
assert.deepEqual(summarizeSpans([]), { spans: [], byCategory: {} });

// Sums group by category and preserve insertion order.
const input = [
  { category: "boot", label: "daemon launch", ms: 120 },
  { category: "ipc", label: "sessions.create", ms: 8 },
  { category: "ipc", label: "sessions.send", ms: 12 },
  { category: "wait", label: "answer", ms: 900 },
  { category: "transport", label: "inject", ms: 3 },
];
const out = summarizeSpans(input);
assert.deepEqual(out.spans, input);
assert.deepEqual(out.byCategory, { boot: 120, ipc: 20, wait: 900, transport: 3 });

// The summary copies the list: later harness pushes must not mutate a past summary.
input.push({ category: "ipc", label: "late", ms: 5 });
assert.equal(out.spans.length, 5);
assert.equal(out.byCategory.ipc, 20);

console.log("span-breakdown.check: ok");
