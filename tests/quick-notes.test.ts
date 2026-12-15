import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

const data = mkdtempSync(path.join(os.tmpdir(), "lh-quick-notes-"));
process.env.LH_DATA_DIR = data;
process.env.LH_AUTH_FILE = path.join(data, "auth.json");
after(() => rmSync(data, { recursive: true }));
const { chatStore } = await import("../src/store/chats.ts");
const { createNotesAgent } = await import("../src/agent/teacher-agent.ts");
const { sessionMarkdown } = await import("../src/core/session-markdown.ts");
const { newUserMessage } = await import("../src/core/native-messages.ts");
const { POST } = await import("../app/api/chats/route.ts");
const { GET: exportMarkdown } = await import("../app/api/chats/[id]/markdown/route.ts");
const { PATHS } = await import("../config.ts");
const { stores } = await import("../src/server/stores.ts");
const { applyCourseAction, coursePromptSegmentForSource } = await import("../src/core/courses.ts");

test("notes creation, immediate generation, follow-up and clean export; legacy kinds remain intact", async () => {
 const res = await POST(new Request("http://localhost/api/chats", { method: "POST", body: JSON.stringify({ title: "Vectors", kind: "notes" }) }));
 assert.equal(res.status, 200);
 const { id } = await res.json();
 assert.equal(chatStore.getChat(id)?.kind, "notes");
 assert.equal(chatStore.listChats().find(c => c.id === id)?.kind, "notes");
 const legacy = chatStore.createChat("Legacy");
 const legacyPath = path.join(PATHS.chats, `${legacy.id}.json`);
 const legacyRecord = JSON.parse(readFileSync(legacyPath, "utf8"));
 delete legacyRecord.kind;
 delete legacyRecord.version;
 writeFileSync(legacyPath, JSON.stringify(legacyRecord));
 assert.equal(chatStore.getChat(legacy.id)?.kind, undefined);
 assert.equal(chatStore.listChats().find(c => c.id === legacy.id)?.kind, "teach");
 const practice = chatStore.createChat("Practice", "practice");
 assert.equal(chatStore.getChat(practice.id)?.kind, "practice");
 const sheet = "## Dot product\n\n$u \\cdot v$\n\n```mermaid\ngraph LR\nA-->B\n```\n\n```python\nprint(1)\n```\n\n## Rapid recap\n- Combine components\n- Check dimensions\n- Check signs";
 const faux = createFauxCore({});
 faux.setResponses([fauxAssistantMessage([fauxText(sheet)]), fauxAssistantMessage([fauxText("A scalar is a single number.")])]);
 const agent = createNotesAgent({ chatId: id, chatStore, jobStore: {} as never, spawn: () => {}, searchAvailable: () => false }, { chatId: id, engine: { model: faux.getModel(), streamFn: faux.streamSimple } });
 assert.match(agent.state.systemPrompt, /Immediately answer/);
 assert.match(agent.state.systemPrompt, /bounded offset\/limit/);
 assert.ok(!agent.state.tools.some(t => ["quiz", "ask_user_question", "probe_done", "plan_init"].includes(t.name)));
 await agent.prompt("Vectors, Cheat Sheet");
 assert.ok(agent.state.messages.some(m => m.role === "assistant"));
 await agent.prompt("What is a scalar?");
 const messages = agent.state.messages.map((m, i) => ({ ...m, id: `notes_${i}` }));
 chatStore.saveMessages(id, messages as unknown as import("../src/core/native-messages.ts").LhMessage[]);
 const exported = await exportMarkdown(new Request(`http://localhost/api/chats/${id}/markdown`), { params: Promise.resolve({ id }) });
 const markdown = await exported.text();
 assert.ok(markdown.includes(sheet));
 assert.match(markdown, /A scalar is a single number/);
 assert.doesNotMatch(markdown, /### (Teacher|Learner)/);
 assert.equal(sessionMarkdown([newUserMessage("topic")], { notes: true }), "");
 const legacyExport = await exportMarkdown(new Request(`http://localhost/api/chats/${legacy.id}/markdown`), { params: Promise.resolve({ id: legacy.id }) });
 assert.equal(legacyExport.status, 200);
 assert.match(await legacyExport.text(), /^# Legacy\n\n\*\*Created:\*\* /);
});

test("course sources remain discoverable, reads stay bounded, and a reopened notes session retains context", async () => {
 const sourcePath = path.join(data, "lecture.md");
 writeFileSync(sourcePath, Array.from({ length: 3000 }, (_, i) => `Lecture line ${i + 1}`).join("\n"));
 const courseId = "crs_notes_regression";
 let state = applyCourseAction(stores.courseStore.read(), { action: "create", name: "Vector calculus" }, { id: courseId, at: "2026-11-30T00:00:00Z" });
 state = applyCourseAction(state, { action: "add-folder", id: courseId, path: data }, { id: "fld_notes_regression", at: "2026-11-30T00:00:00Z" });
 stores.courseStore.write(state);
 const created = await POST(new Request("http://localhost/api/chats", { method: "POST", body: JSON.stringify({ title: "Vectors — Cheat Sheet", kind: "notes", courseId }) }));
 assert.equal(created.status, 200);
 const { id } = await created.json();
 const courseSegment = coursePromptSegmentForSource(stores.courseStore.read(), id);
 assert.ok(courseSegment?.includes(data), "the selected course supplies discoverable source folders");
 const ctx = { chatId: id, chatStore, jobStore: {} as never, spawn: () => {}, searchAvailable: () => false };
 const faux = createFauxCore({});
 const sheet = "## Vectors\n\nA vector has magnitude and direction.\n\n## Rapid recap\n- Magnitude\n- Direction\n- Components";
 faux.setResponses([
  fauxAssistantMessage([fauxToolCall("ls", { path: data, limit: 10 })], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxToolCall("read", { path: sourcePath, offset: 1, limit: 3 })], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxText(sheet)]),
 ]);
 const agent = createNotesAgent(ctx, { chatId: id, courseSegment, engine: { model: faux.getModel(), streamFn: faux.streamSimple } });
 assert.ok(agent.state.systemPrompt.includes("Course: Vector calculus"));
 await agent.prompt("Vectors — Cheat Sheet");
 const results = agent.state.messages.filter(m => m.role === "toolResult");
 assert.equal(results.length, 2);
 assert.ok(results.every(m => !m.isError));
 const listing = JSON.stringify(results.find(m => m.toolName === "ls")?.content);
 assert.ok(listing.includes("lecture.md"));
 const read = results.find(m => m.toolName === "read");
 assert.equal(read?.details, "Lecture line 1\nLecture line 2\nLecture line 3\n\n[2997 more lines in file. Use offset=4 to continue.]");
 const persisted = agent.state.messages.map((m, i) => ({ ...m, id: `source_notes_${i}` })) as unknown as import("../src/core/native-messages.ts").LhMessage[];
 chatStore.saveMessages(id, persisted);
 const reopened = chatStore.getChat(id)!;
 const followup = createFauxCore({});
 followup.setResponses([context => {
  assert.ok(JSON.stringify(context.messages).includes(sheet.replaceAll("\n", "\\n")), "the resumed model receives the generated notes");
  return fauxAssistantMessage([fauxText("For example, (3, 4) has magnitude 5.")]);
 }]);
 const resumed = createNotesAgent(ctx, { chatId: id, courseSegment, messages: reopened.messages, engine: { model: followup.getModel(), streamFn: followup.streamSimple } });
 await resumed.prompt("Go deeper with a worked example.");
 chatStore.saveMessages(id, resumed.state.messages.map((m, i) => ({ ...m, id: `resumed_notes_${i}` })) as unknown as import("../src/core/native-messages.ts").LhMessage[]);
 const exported = await exportMarkdown(new Request(`http://localhost/api/chats/${id}/markdown`), { params: Promise.resolve({ id }) });
 assert.equal(exported.status, 200);
 assert.match(exported.headers.get("content-disposition")!, /attachment; filename=/);
 const markdown = await exported.text();
 assert.ok(markdown.includes(sheet));
 assert.match(markdown, /magnitude 5/);
 assert.doesNotMatch(markdown, /Lecture line|more lines in file|### Tool|### Learner|### Teacher/);
});
