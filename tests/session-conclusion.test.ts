import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { syntheticSession, call } from "./fixtures/session-conclusion/synthetic.ts";
import { derivePlanStatuses, derivePlanStatusesLh, derivedNodeStatus } from "../src/core/contracts/plan.ts";
import { projectView } from "../src/core/view.ts";
import { sessionProgress } from "../src/core/session-progress.ts";
import { planTreeToText } from "../src/core/compaction.ts";
import { registerSessionConclusionPreCheck } from "../src/core/session-conclusion.ts";
import { sessionConclusionTool } from "../src/agent/tools/session-conclusion.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-u5-tests-"));
process.env.LH_DATA_DIR = root;
delete process.env.LH_DATA_CONFIG_FILE;
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
after(() => fs.rmSync(root, { recursive: true }));
const { chatStore } = await import("../src/store/chats.ts");
const { POST, DELETE } = await import("../app/api/chats/[id]/conclude/route.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { subscribe } = await import("../src/core/events.ts");
const conclusion = { at: "2026-01-01T00:00:00Z", by: "teacher" as const, summary: "All topics covered" };
function newChat() {
	const fixture = syntheticSession();
	const chat = chatStore.createChat(fixture.title);
	chatStore.saveTree(chat.id, fixture.tree!);
	chatStore.saveMessages(chat.id, fixture.messages);
	return chat.id;
}
async function execute(chatId: string, input: unknown = { summary: "Covered the lesson." }) {
	const result = await sessionConclusionTool({ chatId, chatStore }).conclude_session!.execute("conclude-test", input);
	return result.details as { ok: boolean; error?: string; uncovered?: string[] };
}
function route(id: string, method: "POST" | "DELETE", body: unknown = {}) {
	return (method === "POST" ? POST : DELETE)(new Request(`http://localhost/api/chats/${id}/conclude`, { method, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }), { params: Promise.resolve({ id }) });
}

test("synthetic 15-node sink fixture reproduces 14/15, then concludes at 15/15 in view/native/compaction", () => {
	const fixture = syntheticSession(), tree = fixture.tree!, view = projectView(fixture.messages);
	assert.equal(sessionProgress("teach", tree, view).covered, 14);
	assert.equal(derivePlanStatusesLh(tree, fixture.messages).current, "synthesis");
	for (const statuses of [derivePlanStatuses(tree, view, conclusion), derivePlanStatusesLh(tree, fixture.messages, conclusion)]) {
		assert.equal(statuses.current, null);
		assert.ok(tree.nodes.every(node => derivedNodeStatus(statuses, node.id) === "covered"));
	}
	const progress = sessionProgress("teach", tree, view, false, undefined, conclusion);
	assert.equal(progress.covered, 15); assert.equal(progress.percent, 100);
	assert.match(progress.label, /Session complete.*15 \/ 15/);
	assert.ok(progress.sections.every(node => node.state === "covered"));
	assert.doesNotMatch(planTreeToText(tree, fixture.messages, conclusion)!, /\[current\]/);
	assert.match(planTreeToText(tree, fixture.messages, conclusion)!, /\[covered\] Synthesis/);
});
test("skipped nodes remain skipped while conclusion settles 100%; further chat preserves conclusion", async () => {
	const id = newChat();
	assert.equal((await execute(id, { summary: "Stopped early", skippedNodeIds: ["topic-2"] })).ok, true);
	const record = chatStore.getChat(id)!;
	chatStore.saveMessages(id, [...record.messages, { id: "followup", role: "user", timestamp: 3, content: "A follow-up question." }]);
	const saved = chatStore.getChat(id)!;
	assert.deepEqual(saved.conclusion, record.conclusion);
	const statuses = derivePlanStatusesLh(saved.tree!, saved.messages, saved.conclusion);
	assert.equal(derivedNodeStatus(statuses, "topic-2"), "skipped");
	const progress = sessionProgress("teach", saved.tree, projectView(saved.messages), false, undefined, saved.conclusion);
	assert.equal(progress.covered, 14); assert.equal(progress.percent, 100);
	assert.equal(progress.sections[1]!.state, "skipped");
});
test("teacher refuses pending and unresolved questions, double conclusion, and unknown ids without a write", async () => {
	const id = newChat();
	const original = chatStore.getChat(id)!.messages;
	const questions: Parameters<typeof call>[2][] = [
		{ question: "Open?" }, // malformed, still unresolved
		{ type: "check", nodeId: "synthesis", question: "What does adding zero change?", options: [{ label: "Nothing", value: "none" }, { label: "The count", value: "count" }], correctAnswer: "none", explanation: "Zero adds no objects." },
	];
	for (const question of questions) {
		chatStore.saveMessages(id, [...original, call("pending", "quiz", question)]);
		assert.match((await execute(id)).error!, /question.*open|unresolved/i);
		assert.equal(chatStore.getChat(id)!.conclusion, undefined);
	}
	chatStore.saveMessages(id, original);
	assert.match((await execute(id, { summary: "Done", skippedNodeIds: ["unknown"] })).error!, /Unknown node ids/);
	assert.equal(chatStore.getChat(id)!.conclusion, undefined);
	assert.equal((await execute(id)).ok, true);
	assert.match((await execute(id)).error!, /already concluded/);
});
test("server pre-check blocks teacher while learner conclusion records uncovered ids as skipped", async () => {
	const id = newChat();
	const dispose = registerSessionConclusionPreCheck(record => { assert.equal(record.id, id); return { uncovered: ["paper-section-2"] }; });
	try {
		assert.deepEqual((await execute(id)).uncovered, ["paper-section-2"]);
		assert.equal((await route(id, "POST")).status, 200);
		assert.ok(chatStore.getChat(id)!.conclusion?.skippedNodeIds?.includes("paper-section-2"));
		chatStore.saveConclusion(id, undefined);
	} finally { dispose(); }
	assert.equal((await execute(id)).ok, true);
});
test("POST persists learner conclusion with no model turn and DELETE reopens, emitting record refresh events", async () => {
	const id = newChat(), before = chatStore.getChat(id)!;
	const events: string[] = [];
	const dispose = subscribe(event => { if (event.type === "record-changed") events.push(event.chatId); });
	try {
		const result = await route(id, "POST", { summary: "Learner finished." });
		assert.equal(result.status, 200);
		assert.equal(chatStore.getChat(id)!.conclusion?.by, "learner");
		assert.deepEqual(chatStore.getChat(id)!.messages, before.messages);
		assert.equal((await route(id, "DELETE")).status, 200);
		assert.equal(chatStore.getChat(id)!.conclusion, undefined);
		assert.equal(sessionProgress("teach", before.tree, projectView(before.messages)).covered, 14);
		assert.deepEqual(events, [id, id]);
	} finally { dispose(); }
});
test("both routes refuse busy turns and POST validates the body", async () => {
	const id = newChat();
	assert.equal(beginTurn(id), true);
	try { assert.equal((await route(id, "POST")).status, 409); assert.equal((await route(id, "DELETE")).status, 409); }
	finally { endTurn(id); }
	assert.equal(chatStore.getChat(id)!.conclusion, undefined);
	assert.equal((await route(id, "POST", { summary: 3 })).status, 400);
	assert.equal((await route(id, "POST", { skippedNodeIds: ["unknown"] })).status, 400);
	assert.equal((await route("chat_missing", "POST")).status, 404);
	assert.equal((await route(id, "POST")).status, 200);
	const saved = chatStore.getChat(id)!.conclusion;
	assert.equal(beginTurn(id), true);
	try { assert.equal((await route(id, "DELETE")).status, 409); }
	finally { endTurn(id); }
	assert.deepEqual(chatStore.getChat(id)!.conclusion, saved);
	const practice = chatStore.createChat("Practice stays separate", "practice");
	assert.equal((await route(practice.id, "POST")).status, 400);
});

// ── review-1 #10/#11: a conclusion belongs to the plan it was made against ───
test("a conclusion made against one plan is ignored for a rewritten plan (derivation, progress, digest-safe)", async () => {
	const id = newChat();
	assert.equal((await execute(id)).ok, true);
	const saved = chatStore.getChat(id)!;
	assert.ok(saved.conclusion?.planKey, "conclusion stores the plan identity");
	const rewritten = { version: 1, nodes: [{ id: "fresh-a", title: "Fresh A" }, { id: "fresh-b", title: "Fresh B" }], edges: [{ from: "fresh-a", to: "fresh-b" }] };
	const view = projectView(saved.messages);
	for (const statuses of [derivePlanStatuses(rewritten, view, saved.conclusion), derivePlanStatusesLh(rewritten, saved.messages, saved.conclusion)]) {
		assert.equal(statuses.concluded, undefined);
		assert.ok(rewritten.nodes.every(n => derivedNodeStatus(statuses, n.id) === "upcoming"));
	}
	const progress = sessionProgress("teach", rewritten, view, false, undefined, saved.conclusion);
	assert.doesNotMatch(progress.label, /Session complete/); assert.equal(progress.covered, 0);
	assert.equal(sessionProgress("teach", saved.tree, view, false, undefined, saved.conclusion).percent, 100, "still complete for its own plan");
});
test("plan_init after a conclusion reopens the session, including one concluded before any plan existed", async () => {
	const { planTools } = await import("../src/agent/tools/plan.ts");
	for (const withPlan of [true, false]) {
		const chat = chatStore.createChat("Plan rewritten after conclusion");
		if (withPlan) chatStore.saveTree(chat.id, syntheticSession().tree!);
		assert.equal((await execute(chat.id, { summary: "Early stop" })).ok, true);
		assert.ok(chatStore.getChat(chat.id)!.conclusion);
		const events: string[] = [];
		const dispose = subscribe(event => { if (event.type === "record-changed") events.push(event.chatId); });
		try {
			const result = await planTools({ chatId: chat.id, chatStore }).plan_init!.execute("t", { mermaid: "graph TD\n  new-a[New A] --> new-b[New B]\n" });
			assert.equal((result.details as { ok: boolean }).ok, true);
		} finally { dispose(); }
		const record = chatStore.getChat(chat.id)!;
		assert.equal(record.conclusion, undefined);
		assert.deepEqual(events, [chat.id]);
		const progress = sessionProgress("teach", record.tree, projectView(record.messages), false, undefined, record.conclusion);
		assert.doesNotMatch(progress.label, /Session complete/);
	}
});
test("compaction never persists conclusion-derived status text, so Reopen cannot leave a stale summary", async () => {
	const { ensureCompacted } = await import("../src/server/compaction.ts");
	const { newUserMessage } = await import("../src/core/index.ts");
	const id = newChat();
	assert.equal((await execute(id, { summary: "Stopped early", skippedNodeIds: ["topic-3"] })).ok, true);
	const record = chatStore.getChat(id)!;
	chatStore.saveMessages(id, [...record.messages, newUserMessage(`big: ${"x".repeat(400 * 1024)}`), newUserMessage(`big: ${"y".repeat(400 * 1024)}`), newUserMessage("recent")]);
	let prompt = "";
	await ensureCompacted({ chatStore, engine: { model: { provider: "faux", id: "t", contextWindow: 1_000_000 } } as never, modelId: "faux:t", kind: "teach", thresholdTokens: 50_000, systemPromptTokens: 100,
		summarize: async p => { prompt = p; return { summary: "Summary.", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }; } }, id);
	assert.notEqual(prompt, "", "compaction ran");
	assert.match(prompt, /Synthetic topic 1/);
	assert.doesNotMatch(prompt, /Session complete/);
	assert.doesNotMatch(prompt, /\[skipped\]/);
	assert.ok(chatStore.getChat(id)!.conclusion, "the conclusion itself is untouched");
});
