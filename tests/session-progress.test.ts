import test from "node:test";
import assert from "node:assert/strict";
import { sessionProgress } from "../src/core/session-progress.ts";
import { projectView, type LhViewMessage } from "../src/core/view.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
const tree = { nodes: [{id: "a", title: "A"}, {id: "b", title: "B"}], edges: [], version: 1 };
const calls = (ids: string[]): LhViewMessage[] => ids.map((id,i) => ({id: `m${i}`, role: "assistant", parts: [{type: "tool-quiz", toolCallId: `c${i}`, state: "output-available", input: {nodeId: id}}]}));
test("legacy session waits for a real plan", () => {
 assert.equal(sessionProgress(undefined, undefined, []).percent, undefined);
 assert.equal(sessionProgress("teach", {...tree,nodes: []}, []).total, 0);
});
test("checkpoint position determines coverage, revisits never double count", () => {
 const progress = sessionProgress("teach", tree, calls(["a", "a", "b", "a"]));
 assert.equal(progress.covered, 1);
 assert.equal(progress.sections[0]?.state, "current");
 assert.equal(progress.percent, 50);
 assert.equal(progress.sections[1]?.messageId, "m2");
});
test("plan rewrites discard removed nodes and do not consume side chat history", () => {
 const progress = sessionProgress("teach", { ...tree, nodes: [{id: "c", title: "C"}] }, calls(["a", "b"]));
 assert.equal(progress.covered, 0);
 assert.equal(progress.sections[0]?.state, "remaining");
});
test("practice counts acknowledged outcomes, not dangling conclude calls", () => {
 const messages: LhViewMessage[] = [{ id: "m", role: "assistant", parts: [
 {type: "tool-problem", toolCallId: "p", state: "output-available", input: {}},
 {type: "tool-conclude", toolCallId: "c", state: "input-available", input: {}},
 ]}];
 assert.equal(sessionProgress("practice", null, messages).covered, 0);
 messages[0]!.parts.push({type: "tool-conclude", toolCallId: "c2", state: "output-available", output: {ok: true}});
 assert.equal(sessionProgress("practice", null, messages).percent, 100);
});
test("notes counts actual sections and only completes when settled", () => {
 const messages: LhViewMessage[] = [{ id: "m", role: "assistant", parts: [{type: "text", text: "## Definitions\nText\n## Recap\n- Key point"}]}];
 assert.equal(sessionProgress("notes", null, messages, true).percent, undefined);
 assert.equal(sessionProgress("notes", null, messages).total, 2);
 assert.equal(sessionProgress("notes", null, messages).percent, 100);
});
test("native transcript projection drives the same real checkpoint path", () => {
 const native: LhMessage[] = ["a", "b"].map((id, index) => ({
  id, role: "assistant", timestamp: index,
  api: "faux", provider: "test", model: "test-model", stopReason: "toolUse",
  usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
  content: [{type: "toolCall", id: `call-${id}`, name: "quiz", arguments: {nodeId: id}}],
 }));
 assert.equal(sessionProgress("teach", tree, projectView(native)).covered, 1);
});
test("real native practice pose and conclude project into counted progress", () => {
 const assistant = (id: string, name: string): LhMessage => ({
  id, role: "assistant", timestamp: 0, api: "faux", provider: "test", model: "test", stopReason: "toolUse",
  usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
  content: [{type: "toolCall", id, name, arguments: {statement: "Compute 2+2"}}],
 });
 const native: LhMessage[] = [assistant("pose", "problem")];
 assert.equal(sessionProgress("practice", null, projectView(native)).total, 1);
 native.push(assistant("finish", "conclude"), {id: "result", role: "toolResult", toolCallId: "finish", toolName: "conclude", content: [{type: "text", text: "Done"}], details: {ok: true}, isError: false, timestamp: 1});
 const progress = sessionProgress("practice", null, projectView(native));
 assert.equal(progress.covered, 1);
 assert.equal(progress.percent, 100);
 assert.ok(progress.sections[0]?.messageId);
});
