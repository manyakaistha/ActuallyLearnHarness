import assert from "node:assert/strict";
import { test } from "node:test";
import { createExtractionScheduler } from "../src/server/extraction-scheduler.ts";

test("startup resumes only eligible conversations, respects the toggle, and debounces settled turns", async () => {
 let enabled = false;
 const remaining = new Set(["old", "busy", "notes", "practice"]);
 const calls: string[] = [];
 const scheduler = createExtractionScheduler({chatIds: () => [...remaining], enabled: () => enabled,
  eligible: id => remaining.has(id) && id === "old", concurrency: () => 8, debounceMs: 5,
  run: async id => { calls.push(id); remaining.delete(id); }, onError: error => {throw error;}});
 await scheduler.sweep();
 assert.deepEqual(calls, []);
 enabled = true;
 scheduler.schedule("old"); scheduler.schedule("old");
 await new Promise(resolve => setTimeout(resolve, 20));
 await scheduler.flush();
 assert.deepEqual(calls, ["old"]);
 await scheduler.sweep();
 assert.deepEqual(calls, ["old"], "busy/passive/covered sessions do not extract");
 scheduler.dispose();
});
test("cross-chat workers are bounded and failed work cools down without stopping other chats", async () => {
 let active = 0, peak = 0;
 const calls: string[] = [], errors: unknown[] = [];
 const scheduler = createExtractionScheduler({chatIds: () => ["failed", "a", "b", "c"], enabled: () => true,
  eligible: () => true, concurrency: () => 8, retryMs: 60_000,
  run: async id => { active++; peak = Math.max(peak, active); calls.push(id); await Promise.resolve(); active--; if (id === "failed") throw new Error("quota exhausted"); }, onError: error => errors.push(error)});
 await scheduler.sweep();
 assert.equal(peak, 2);
 assert.equal(errors.length, 1);
 assert.equal(calls.length, 4);
 await scheduler.sweep();
 assert.equal(calls.length, 4, "no repeated API attempts while work is cooling down");
 scheduler.dispose();
});
test("an in-flight automatic run gets a live gate for new turns and disabled settings", async () => {
 let enabled = true, busy = false;
 let gate: (() => boolean) | undefined;
 let finish!: () => void;
 const wait = new Promise<void>(resolve => { finish = resolve; });
 const scheduler = createExtractionScheduler({chatIds: () => ["chat"], enabled: () => enabled,
  eligible: () => !busy, concurrency: () => 1,
  run: async (_id, shouldContinue) => { gate = shouldContinue; await wait; }, onError: error => {throw error;}});
 const run = scheduler.sweep();
 assert.equal(gate?.(), true);
 busy = true; assert.equal(gate?.(), false);
 busy = false; enabled = false; assert.equal(gate?.(), false);
 finish(); await run; scheduler.dispose();
});
