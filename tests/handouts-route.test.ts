import assert from "node:assert/strict";
import { test, after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handoutRequest, selectHandoutSessions } from "../src/core/handouts.ts";
import { fixtureCourses, handoutFixtures } from "./fixtures/handouts.ts";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-handouts-route-"));
process.env.LH_DATA_DIR = root; delete process.env.LH_DATA_CONFIG_FILE;
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
after(() => fs.rmSync(root, { recursive: true }));
const { generateHandout, getHandoutDigest, listHandouts } = await import("../src/server/handouts.ts");
const { stores } = await import("../src/server/stores.ts");
fs.mkdirSync(path.join(root, "chats"), { recursive: true });
for (const chat of handoutFixtures()) fs.writeFileSync(path.join(root, "chats", `${chat.id}.json`), JSON.stringify(chat));
stores.courseStore.write(fixtureCourses);
const request = (value: unknown) => new Request("http://localhost/api/handouts", { method: "POST", body: JSON.stringify(value) });

test("scope validation supports one, selected and course scope; rejects invalid combinations", async () => {
	for (const input of [{}, { template: "revision" }, { chatIds: [], template: "revision" }, { courseId: "../bad", template: "revision" }, { chatIds: ["chat_derivatives"], template: "bogus" }, { courseId: "crs_math", template: "revision", density: "bogus" }]) {
		assert.equal((await generateHandout(request(input))).status, 400);
	}
	assert.equal((await generateHandout(request({ courseId: "missing", template: "revision" }))).status, 400);
	assert.equal((await generateHandout(request({ chatIds: ["missing"], template: "revision" }))).status, 400);
	assert.throws(() => selectHandoutSessions(handoutRequest.parse({ chatIds: ["chat_derivatives"], courseId: "crs_math", template: "revision" }), handoutFixtures(), { ...fixtureCourses, membership: {} }), /outside/);
});

test("creation persists normal notes provenance, course and exact selected sources before honest model gate", async () => {
	for (const [scope, expected] of [
		[{ chatIds: ["chat_derivatives"] }, ["chat_derivatives"]],
		[{ chatIds: ["chat_practice", "chat_derivatives"], courseId: "crs_math" }, ["chat_derivatives", "chat_practice"]],
		[{ courseId: "crs_math" }, ["chat_derivatives", "chat_practice", "chat_notes"]],
	] as const) {
		const response = await generateHandout(request({ ...scope, template: "revision" }));
		assert.equal(response.status, 503, await response.clone().text());
		const body = await response.json();
		const record = stores.chatStore.getChat(body.id)!;
		assert.equal(record.kind, "notes"); assert.equal(record.notesSource?.template, "revision");
		assert.deepEqual(record.notesSource?.chatIds, expected);
		if ("courseId" in scope) assert.equal(stores.courseStore.read().membership[body.id], scope.courseId);
	}
	const listed = await (await listHandouts()).json();
	assert.equal(listed.sessions.filter((s: { notesSource?: unknown }) => s.notesSource).length, 3);
});

test("digest endpoint is read-only and validates scope", async () => {
	assert.equal((await getHandoutDigest(new Request("http://localhost/api/handouts/digest"))).status, 400);
	const response = await getHandoutDigest(new Request("http://localhost/api/handouts/digest?chatIds=chat_derivatives,chat_practice"));
	assert.equal(response.status, 200); assert.match((await response.json()).text, /forgot the coefficient/);
});

test("generation waits for the real notes turn to persist and reports provider failures", async () => {
	const { createFauxCore, fauxAssistantMessage, fauxText } = await import("@earendil-works/pi-ai");
	const { createNotesAgent } = await import("../src/agent/teacher-agent.ts");
	const { handleChatInput } = await import("../src/server/chat-handler.ts");
	const { runningTurn } = await import("../src/server/turn-runs.ts");
	const { sessionMarkdown } = await import("../src/core/session-markdown.ts");
	process.env.OPENROUTER_API_KEY = "test-key-presence-gate";
	for (const fail of [false, true]) {
		const faux = createFauxCore({});
		faux.setResponses([fail ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "Fixture provider refused the model" }) : fauxAssistantMessage([fauxText("## Revision\n\nThe derivative of x² is 2x.\n\n## Self-test\nDifferentiate x².\n\n## Answers\n2x.")])]);
		const response = await generateHandout(request({ chatIds: ["chat_derivatives"], template: "revision" }), async (id, input) => {
			stores.chatStore.saveSettings(id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
			return handleChatInput(id, input, opts => createNotesAgent({ chatId: id, chatStore: stores.chatStore, jobStore: stores.jobStore, spawn: () => {}, searchAvailable: () => false }, { ...opts, engine: { model: faux.getModel(), streamFn: faux.streamSimple } }));
		});
		const body = await response.json();
		assert.equal(response.status, fail ? 502 : 201, JSON.stringify(body));
		assert.equal(runningTurn(body.id), undefined, "generation must finish before the route returns");
		const saved = stores.chatStore.getChat(body.id)!;
		if (fail) assert.match(body.error, /Fixture provider refused/);
		else { assert.match(sessionMarkdown(saved.messages, { notes: true }), /The derivative of x² is 2x/); assert.equal(saved.turns?.length, 1); }
	}
});
