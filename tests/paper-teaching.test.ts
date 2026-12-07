import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import type { ShowImageDetails } from "../src/core/contracts/chat.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { fixtureDossier } from "./fixtures/paper-teaching/dossier.ts";
import { call } from "./fixtures/session-conclusion/synthetic.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-teaching-"));
process.env.LH_DATA_DIR = root;
delete process.env.LH_DATA_CONFIG_FILE;
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
process.env.OPENROUTER_API_KEY = "test-key-presence-gate";
after(() => fs.rmSync(root, { recursive: true }));
const { paperDirectory } = await import("../src/store/papers.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { paperSegment, paperToolSourceFor } = await import("../src/server/paper-teaching.ts");
const { paperOutline } = await import("../src/core/paper-outline.ts");
const { paperTools } = await import("../src/agent/tools/paper.ts");
const { createTeacherTools, createProberTools } = await import("../src/agent/tools.ts");
const { composeInstructions, createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { paperCoverage } = await import("../src/core/paper-coverage.ts");
const { buildAnswer, normalizeOptions, resolveCorrect } = await import("../src/core/question-core.ts");
const { sessionProgress } = await import("../src/core/session-progress.ts");
const { projectView } = await import("../src/core/view.ts");
const { sessionConclusionTool } = await import("../src/agent/tools/session-conclusion.ts");
const { POST: create } = await import("../app/api/chats/route.ts");
const { GET: getImage } = await import("../app/api/chats/[id]/images/[snapshotId]/route.ts");
const { GET: getRecord } = await import("../app/api/chats/[id]/route.ts");
const { POST: conclude } = await import("../app/api/chats/[id]/conclude/route.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { readSettings, writeSettings } = await import("../src/store/settings.ts");
const paperId = "abcd0123456789ef";
const directory = paperDirectory(paperId);
fs.mkdirSync(path.join(directory, "pages"), { recursive: true });
fs.writeFileSync(path.join(directory, "paper.md"), "--- Page 1 ---\n\n# Method\n\nA weighted sum scored 90%.\n\n# Results\n\nA 10 point gain.\n\n--- Page 2 ---\n\n# Limits\n\nOnly two inputs.");
fs.writeFileSync(path.join(directory, "index.json"), JSON.stringify({ pageCount: 2, outline: [{ heading: "Method", level: 1, page: 1 }, { heading: "Results", level: 1, page: 1 }, { heading: "Limits", level: 1, page: 2 }], references: [], imageOnlyPages: [] }));
fs.writeFileSync(path.join(directory, "pages/p-001.png"), createCanvas(16, 12).toBuffer("image/png"));
function saveDossier(status = fixtureDossier().status) { fs.writeFileSync(path.join(directory, "dossier.json"), JSON.stringify({ ...fixtureDossier(), status })); }
saveDossier();
const post = (body: unknown) => create(new Request("http://test/api/chats", { method: "POST", body: JSON.stringify(body) }));
async function newChat() {
	const response = await post({ title: "Teach the mechanism", paper: { id: paperId, title: "Untrusted client title" } });
	assert.equal(response.status, 200);
	const { id } = await response.json() as { id: string };
	return chatStore.getChat(id)!;
}
function answered(id: string, nodeId: string): LhMessage[] {
	return [call(id, "explain", { nodeId, type: "check", question: "Why does weighting help?", correctAnswer: "It prioritizes relevant inputs." }), { id: `${id}-result`, role: "toolResult", toolName: "explain", toolCallId: `call-${id}`, timestamp: 1, isError: false, content: [{ type: "text", text: "Correct explanation" }], details: { correct: true } }];
}
const required = ["C1", "M1", "E1", "L1"];
const tree = { version: 1, nodes: required.map(id => ({ id: `${id.toLowerCase()}-mechanism`, title: id })), edges: [] };

test("chat creation validates the paper stamp and preserves it through store and API writes", async () => {
	for (const paper of [null, {}, { id: "../../secret" }, { id: 3 }]) assert.equal((await post({ paper })).status, 400);
	for (const kind of ["practice", "notes"]) assert.equal((await post({ kind, paper: { id: paperId } })).status, 400);
	assert.equal((await post({ paper: { id: "0".repeat(16) } })).status, 404);
	const chat = await newChat();
	assert.deepEqual(chat.paper, { id: paperId, title: fixtureDossier().meta.title });
	assert.equal(chat.kind ?? "teach", "teach");
	chatStore.saveMessages(chat.id, []); chatStore.saveTree(chat.id, tree); chatStore.saveSettings(chat.id, {});
	assert.deepEqual(chatStore.listChats().find(c => c.id === chat.id)!.paper, chat.paper);
	const response = await getRecord(new Request(`http://test/api/chats/${chat.id}`), { params: Promise.resolve({ id: chat.id }) });
	const saved = await response.json();
	assert.deepEqual(saved.paper, chat.paper);
	assert.equal(saved.paperDossier.status, "ready");
});

test("paper doctrine is conditional, reaches both prompt phases, refreshes status, and budgets outline", async () => {
	const chat = await newChat();
	assert.equal(paperSegment(chatStore.createChat("Ordinary")), null);
	assert.equal(paperSegment({ ...chat, kind: "practice" }), null);
	for (const status of ["building", "partial", "failed", "ready"] as const) {
		saveDossier(status);
		for (const phase of ["prober", "teacher"] as const) {
			const prompt = composeInstructions(phase, undefined, paperSegment(chat));
			assert.match(prompt, new RegExp(`Dossier status: ${status}`));
			assert.match(prompt, /probe prerequisites, never the paper/);
			assert.match(prompt, /generative dependency DAG/);
			assert.match(prompt, /symbol, a toy numeric instance/);
			assert.match(prompt, /C1 \(p\. 1\)/);
		}
	}
	const dossier = fixtureDossier();
	dossier.components = Array.from({ length: 1000 }, (_, i) => ({ ...dossier.components[0]!, id: `M${i + 1}`, name: "x".repeat(300) }));
	assert.ok(paperOutline(dossier).length < 7200);
	assert.match(paperOutline(dossier), /truncated/);
});

test("paper tools are registered only for paper teaching; ids and bounded sections resolve", async () => {
	const chat = await newChat();
	const ctx = { chatId: chat.id, chatStore, jobStore, spawn: () => {}, paperSource: paperToolSourceFor(chat) };
	assert.deepEqual(Object.keys(paperTools({ ...ctx, chatId: chatStore.createChat("Plain").id })), []);
	assert.ok(createTeacherTools(ctx).paper_item);
	assert.ok(!createProberTools({ ...ctx, graphStore: {} as never, deliver: () => {} }).paper_item);
	const tools = paperTools(ctx, ctx.paperSource);
	const outline = await tools.paper_outline!.execute("outline", {});
	assert.match(JSON.stringify(outline.content), /M1.*Weighted sum/);
	const item = await tools.paper_item!.execute("claim", { id: "C1" });
	assert.equal((item.details as { quote: string }).quote, "The weighted model scored 90%.");
	await assert.rejects(tools.paper_item!.execute("bad", { id: "M999" }), /Unknown paper item/);
	const section = await tools.paper_section!.execute("page", { page: 1 });
	assert.match(JSON.stringify(section.content), /90%/);
	assert.doesNotMatch(JSON.stringify(section.content), /Only two inputs/);
	const method = await tools.paper_section!.execute("heading", { heading: "method" });
	assert.match(JSON.stringify(method.content), /weighted sum/);
	assert.doesNotMatch(JSON.stringify(method.content), /10 point/);
	await assert.rejects(tools.paper_section!.execute("bad", { heading: "missing" }), /Unknown paper heading/);
	await assert.rejects(tools.paper_section!.execute("both", { page: 1, heading: "Method" }), /exactly one/);
});

test("paper figure creates a bounded model image and stored image-card payload, refusing paths and escapes", async () => {
	const chat = await newChat(), tool = paperTools({ chatId: chat.id, chatStore }, paperToolSourceFor(chat)).paper_figure!;
	for (const selector of [{ id: "F1" }, { id: "Q1" }, { page: 1 }]) {
		const result = await tool.execute("figure", selector);
		const details = result.details as ShowImageDetails;
		assert.equal(details.width, 16);
		assert.equal(details.height, 12);
		assert.equal(details.path, fs.realpathSync(path.join(directory, "pages/p-001.png")));
		assert.ok(chatStore.getChat(chat.id)!.imageSnapshots![details.snapshotId]);
		const response = await getImage(new Request("http://test/image"), { params: Promise.resolve({ id: chat.id, snapshotId: details.snapshotId }) });
		assert.equal(response.status, 200);
		assert.ok((await response.json()).data);
		const image = result.content.find(c => c.type === "image");
		assert.ok(image?.type === "image");
		assert.ok(Buffer.from(image.data, "base64").length <= 180 * 1024);
	}
	for (const selector of [{ id: "../../auth.json" }, { id: "/etc/passwd" }, { page: 1001 }, { id: "F999" }, {}, { id: "F1", page: 1 }]) await assert.rejects(tool.execute("bad", selector));
	const outside = path.join(root, "outside.png"); fs.writeFileSync(outside, createCanvas(2, 2).toBuffer("image/png"));
	const link = path.join(directory, "pages/p-002.png"); fs.symlinkSync(outside, link);
	try { await assert.rejects(tool.execute("escape", { page: 2 }), /escapes the dossier/); }
	finally { fs.unlinkSync(link); }
});

test("panel coverage ticks supporting claims the transcript touched, without making them required", () => {
	const base = fixtureDossier();
	const dossier = { ...base, claims: [...base.claims, { ...base.claims[0]!, id: "C6", kind: "supporting" as const }] };
	const messages = [call("s", "quiz", { type: "check", nodeId: "c6-order" })];
	const coverage = paperCoverage(tree, messages, dossier);
	assert.ok(coverage.touchedAny.includes("C6"));
	assert.ok(!coverage.required.includes("C6"));
	assert.ok(!coverage.touched.includes("C6"));
});

test("coverage requires exact dossier prefixes, counts quiz/explain calls, and survives rewrites", () => {
	const messages = [...answered("m", "m1-mechanism"), call("c", "quiz", { type: "predict", nodeId: "c1-gap" }), call("wrong", "quiz", { type: "check", nodeId: "e10-results" }), call("unprefixed", "explain", { nodeId: "L1" }), call("other", "ask_user_question", { nodeId: "l1-limits" })];
	assert.deepEqual(paperCoverage(tree, messages, fixtureDossier()), { required, touched: ["C1", "M1"], touchedAny: ["C1", "M1"], uncovered: ["E1", "L1"] });
	assert.deepEqual(paperCoverage({ ...tree, nodes: [] }, projectView(messages), fixtureDossier()).touched, ["C1", "M1"]);
	assert.deepEqual(paperCoverage(null, [], fixtureDossier()).required, required);
	assert.equal(sessionProgress("teach", tree, projectView(messages), false, undefined, undefined, fixtureDossier()).percent, 50);
});

test("paper conclusion rejects uncovered items, then accepts covered items or learner-approved skips", async () => {
	const chat = await newChat(); chatStore.saveTree(chat.id, tree);
	const tool = sessionConclusionTool({ chatId: chat.id, chatStore }).conclude_session!;
	const early = await tool.execute("early", { summary: "Done" });
	assert.deepEqual((early.details as { uncovered: string[] }).uncovered, required);
	assert.equal(chatStore.getChat(chat.id)!.conclusion, undefined);
	chatStore.saveMessages(chat.id, answered("m", "m1-mechanism"));
	const done = await tool.execute("skip", { summary: "Stopped by agreement", skippedNodeIds: ["C1", "e1-mechanism", "L1"] });
	assert.equal((done.details as { ok: boolean }).ok, true);
	assert.ok(chatStore.getChat(chat.id)!.conclusion?.skippedNodeIds?.includes("c1-mechanism"));
	assert.ok(chatStore.getChat(chat.id)!.conclusion?.skippedNodeIds?.includes("l1-mechanism"));
	assert.equal(sessionProgress("teach", tree, projectView(chatStore.getChat(chat.id)!.messages), false, undefined, chatStore.getChat(chat.id)!.conclusion, fixtureDossier()).percent, 100);
	const complete = await newChat();
	chatStore.saveTree(complete.id, tree);
	chatStore.saveMessages(complete.id, required.flatMap(id => answered(id, `${id.toLowerCase()}-mechanism`)));
	const result = await sessionConclusionTool({ chatId: complete.id, chatStore }).conclude_session!.execute("done", { summary: "All checked" });
	assert.equal((result.details as { ok: boolean }).ok, true);
});

test("learner-side conclusion bypasses coverage refusal and records uncovered ids without a model", async () => {
	const chat = await newChat(); chatStore.saveTree(chat.id, tree);
	chatStore.saveMessages(chat.id, answered("m", "m1-mechanism"));
	const before = chatStore.getChat(chat.id)!.messages;
	const response = await conclude(new Request("http://test/conclude", { method: "POST", body: "{}" }), { params: Promise.resolve({ id: chat.id }) });
	assert.equal(response.status, 200);
	const saved = chatStore.getChat(chat.id)!;
	assert.equal(saved.conclusion?.by, "learner");
	for (const id of ["C1", "E1", "L1"]) assert.ok(saved.conclusion?.skippedNodeIds?.includes(id));
	assert.ok(!saved.conclusion?.skippedNodeIds?.includes("M1"));
	assert.deepEqual(saved.messages, before);
});

test("degraded teaching on a failed dossier tracks plan progress, and touched paper items stay covered across skipped sub-nodes", async () => {
	const failedDossier = { ...fixtureDossier(), claims: [], components: [], experiments: [], limitations: [], status: "failed" as const, notices: ["All passes failed"] };
	const fallbackTree = { version: 1, nodes: [{ id: "overview", title: "Overview" }, { id: "mechanism", title: "Mechanism" }], edges: [{ from: "overview", to: "mechanism" }] };
	const fallbackProgress = sessionProgress("teach", fallbackTree, projectView([...answered("ov", "overview"), ...answered("me", "mechanism")]), false, undefined, undefined, failedDossier);
	assert.equal(fallbackProgress.total, 2);
	assert.equal(fallbackProgress.covered, 1);
	assert.equal(fallbackProgress.percent, 50);

	const chat = await newChat();
	const splitTree = {
		version: 1,
		nodes: [
			{ id: "c1-mechanism", title: "C1" },
			{ id: "m1-part-a", title: "M1a" },
			{ id: "m1-part-b", title: "M1b" },
			{ id: "e1-mechanism", title: "E1" },
			{ id: "l1-mechanism", title: "L1" },
		],
		edges: [],
	};
	chatStore.saveTree(chat.id, splitTree);
	chatStore.saveMessages(chat.id, answered("m", "m1-part-a"));
	const response = await conclude(new Request("http://test/conclude", { method: "POST", body: "{}" }), { params: Promise.resolve({ id: chat.id }) });
	assert.equal(response.status, 200);
	const saved = chatStore.getChat(chat.id)!;
	const progress = sessionProgress("teach", splitTree, projectView(saved.messages), false, undefined, saved.conclusion, fixtureDossier());
	assert.equal(progress.sections.find(s => s.id === "M1")?.state, "covered");
	assert.equal(progress.covered, 1);
	assert.equal(progress.percent, 100);
});

test("faux-provider paper session: real route, prompt, tools, early refusal, tagged checks, stored conclusion and 100%", async () => {
	const chat = await newChat();
	chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	// Disable background extraction for this fixture, as in the existing agent-flow tests.
	writeSettings({ ...(readSettings() ?? { version: 1 }), graph: { autoExtract: false } } as Parameters<typeof writeSettings>[0]);
	const faux = createFauxCore({});
	const steps: FauxResponseStep[] = [
		context => { const prompt = JSON.stringify(context.messages.filter(m => m.role === "system")); assert.match(prompt, /Paper session: probe prerequisites/); assert.match(prompt, /Dossier status: ready/); return fauxAssistantMessage([fauxToolCall("paper_outline", {}, { id: "outline" })], { stopReason: "toolUse" }); },
		() => fauxAssistantMessage([fauxToolCall("paper_figure", { id: "F1" }, { id: "figure" })], { stopReason: "toolUse" }),
		() => fauxAssistantMessage([fauxToolCall("conclude_session", { summary: "Too early" }, { id: "early" })], { stopReason: "toolUse" }),
		context => { assert.match(JSON.stringify(context.messages), /Coverage is incomplete: C1, M1, E1, L1/); return fauxAssistantMessage([fauxToolCall("plan_init", { mermaid: `graph TD\n  ${tree.nodes.map(n => `${n.id}[${n.title}]`).join(" --> ")}` }, { id: "plan" })], { stopReason: "toolUse" }); },
		() => fauxAssistantMessage([fauxText("We will check each mechanism and its evidence.")]),
		...required.map(id => (() => fauxAssistantMessage([fauxToolCall("quiz", { options: [{ label: "Relevant evidence", value: "relevant" }, { label: "Unrelated noise", value: "noise" }], explanation: "Weighting prioritizes relevant evidence within the tested scope.", nodeId: `${id.toLowerCase()}-mechanism`, type: "check", question: `Explain ${id} in your own words.`, correctAnswer: "relevant" }, { id: `check-${id}` })], { stopReason: "toolUse" })) as FauxResponseStep),
		() => fauxAssistantMessage([fauxToolCall("conclude_session", { summary: "Mechanism, evidence and limits checked." }, { id: "complete" })], { stopReason: "toolUse" }),
	];
	faux.setResponses(steps);
	const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
	const factory: NonNullable<Parameters<typeof handleChatInput>[2]> = opts => createTeacherAgent({ chatId: chat.id, chatStore, jobStore, spawn: () => {}, paperSource: paperToolSourceFor(chat) }, { ...opts, engine, toolToggles: { ...opts.toolToggles, explain: false } });
	async function turn(input: Parameters<typeof handleChatInput>[1]) {
		const response = await handleChatInput(chat.id, input, factory);
		assert.equal(response.status, 200, await response.clone().text());
		const running = runningTurn(chat.id);
		if (running) await new Response(running.subscribe()).text();
	}
	await turn({ type: "text", text: "Teach me this paper." });
	let saved = chatStore.getChat(chat.id)!;
	const early = saved.messages.find(m => m.role === "toolResult" && m.toolCallId === "early");
	assert.ok(early?.role === "toolResult", JSON.stringify(saved.messages));
	assert.deepEqual((early.details as { uncovered: string[] }).uncovered, required);
	assert.equal(saved.conclusion, undefined);
	await turn({ type: "text", text: "Continue." });
	for (const id of required) {
		const options = normalizeOptions([{ label: "Relevant evidence", value: "relevant" }, { label: "Unrelated noise", value: "noise" }]);
		const answer = buildAnswer({ id: `check-${id}`, kind: "quiz", question: `Explain ${id} in your own words.`, mode: "single-select", options, correctIndices: resolveCorrect("relevant", options).indices, explanation: "Weighting prioritizes relevant evidence within the tested scope.", createdAt: new Date().toISOString() }, { values: ["relevant"] });
		await turn({ type: "answer", toolCallId: `check-${id}`, answer });
	}

	saved = chatStore.getChat(chat.id)!;
	assert.equal(saved.conclusion?.by, "teacher");
	assert.ok(Object.keys(saved.imageSnapshots ?? {}).length);
	assert.equal(paperCoverage(saved.tree, saved.messages, fixtureDossier()).uncovered.length, 0);
	assert.equal(sessionProgress("teach", saved.tree, projectView(saved.messages), false, undefined, saved.conclusion, fixtureDossier()).percent, 100);
	console.log(`PAPER_E2E ${JSON.stringify({ paper: saved.paper, tools: saved.messages.filter(m => m.role === "toolResult").map(m => m.role === "toolResult" ? m.toolName : ""), rejected: (early.details as { uncovered: string[] }).uncovered, conclusion: saved.conclusion, progress: 100 })}`);
});
