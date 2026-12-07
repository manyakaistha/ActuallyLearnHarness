/** Against an isolated server seeded with tests/fixtures/handouts.ts.
 * LH_HANDOUT_URL=http://localhost:3211 node --import tsx scripts/verify-handouts-real.ts
 * Uses the connected Copilot catalog and prints actual Markdown exports. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const origin = process.env.LH_HANDOUT_URL ?? "http://localhost:3211";
const output = fs.mkdtempSync(path.join(os.tmpdir(), "lh-handouts-evidence-"));
async function json(route: string, body?: unknown, method = "POST") {
	const response = await fetch(origin + route, body === undefined ? undefined : { method, headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
	const result = await response.json();
	assert.ok(response.ok, `${route}: ${response.status} ${JSON.stringify(result)}`);
	return result;
}
const initial = await json("/api/handouts");
assert.ok(initial.sessions.some((s: { id: string; title: string }) => s.id === "chat_derivatives" && s.title === "Derivatives and the chain rule"), "Seed the isolated handout fixture before using this script.");
const catalog = await json("/api/models");
const model = catalog.models.find((m: { provider: string; id: string }) => m.provider.includes("github-copilot") && m.id === "gpt-4.1");
assert.ok(model, "Expected Copilot model is absent; inspect the live catalog before choosing another.");
const coordinates = { provider: model.provider, id: model.id };
await json("/api/settings/models", { strong: { model: coordinates, thinkingLevel: "off" } }, "PUT");
console.log(`Real model: ${coordinates.provider}:${coordinates.id}; isolated fixture course crs_math.`);
const cases = [
	{ name: "revision", input: { chatIds: ["chat_derivatives"], courseId: "crs_math", template: "revision", density: "Cheat Sheet" }, expected: ["chat_derivatives"] },
	{ name: "mistakes", input: { chatIds: ["chat_derivatives", "chat_practice"], courseId: "crs_math", template: "mistakes", density: "Structured Summary" }, expected: ["chat_derivatives", "chat_practice"] },
	{ name: "course", input: { courseId: "crs_math", template: "session", density: "Cheat Sheet" }, expected: ["chat_derivatives", "chat_practice", "chat_notes"] },
];
for (const check of cases) {
	const created = await json("/api/handouts", check.input);
	assert.deepEqual(created.notesSource.chatIds, check.expected);
	const response = await fetch(`${origin}/api/chats/${created.id}/markdown`);
	assert.equal(response.status, 200);
	const markdown = await response.text();
	assert.ok(markdown.length > 300, "Export is empty or title-only");
	assert.doesNotMatch(markdown, /### Learner|### Teacher/);
	if (check.name === "revision") { assert.match(markdown, /```mermaid/); assert.match(markdown, /self.test/i); assert.match(markdown, /answers/i); }
	if (check.name === "mistakes") {
		assert.match(markdown, /90\s*%/); assert.match(markdown, /2x/); assert.match(markdown, /x\^2|x²|x\s*\^\s*\{2\}/);
		assert.match(markdown, /3x\^2|3x²|3x\^\{2\}/); assert.match(markdown, /hint/i); assert.match(markdown, /surrender|inner derivative/i);
	}
	fs.writeFileSync(path.join(output, check.name + ".md"), markdown);
	fs.writeFileSync(path.join(output, check.name + ".json"), JSON.stringify(created, null, 2));
	console.log(`\n--- ${check.name}: POST 201, export 200, source IDs ${created.notesSource.chatIds.join(", ")} ---\n${markdown.slice(0, 5400)}${markdown.length > 5400 ? "\n[trimmed; complete Markdown saved]" : ""}`);
}
const library = await json("/api/handouts");
assert.equal(library.sessions.filter((s: { notesSource?: unknown; courseId: string }) => s.notesSource && s.courseId === "crs_math").length, initial.sessions.filter((s: { notesSource?: unknown; courseId: string }) => s.notesSource && s.courseId === "crs_math").length + 3);
console.log(`\nPASS: three real notes handouts, exact scope provenance, notes-only Markdown, seeded mistakes retained. Evidence: ${output}`);
