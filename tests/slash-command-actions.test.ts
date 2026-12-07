import assert from "node:assert/strict";
import { test } from "node:test";
import { runSlashCommand, slashLiteral, type SlashActions } from "../components/slash-command-actions";
import { SLASH_COMMANDS } from "../src/core/slash-commands";

function fixture(overrides: Partial<SlashActions["context"]> = {}) {
	const calls: { action: string; args: unknown[] }[] = [];
	const record = (action: string) => (...args: unknown[]) => { calls.push({ action, args }); };
	const actions: SlashActions = {
		chatId: "chat_test", context: { kind: "teach", busy: false, hasPlan: true, hasPendingQuestion: false, nextReady: true, retryable: true, ...overrides },
		send: record("send"), text: record("text"), plan: record("plan"), progress: record("progress"), hint: record("hint"), side: record("side"), start: record("start"), exportMarkdown: record("exportMarkdown"), think: record("think"), rename: record("rename"), newSession: record("newSession"), stop: record("stop"), retry: record("retry"), find: record("find"), course: record("course"), model: record("model"), shortcuts: record("shortcuts"), help: record("help"), event: record("event"), notice: record("notice"),
	};
	return { calls, actions };
}
const cases: [string, string, unknown[]][] = [
	["/plan", "plan", []], ["/progress", "progress", []],
	["/next", "text", ["Continue to the next step in the lesson."]],
	["/skip calculus", "text", ["Skip ahead to calculus."]],
	["/hint", "text", ["Give me a hint for this without revealing the answer."]],
	["/explain integrals", "text", ["Explain integrals differently, using simpler language."]],
	["/example", "text", ["Show me a worked example, step by step."]],
	["/quiz calculus", "text", ["Quiz me now on calculus."]],
	["/recap", "text", ["Recap what we have covered so far, including the key ideas and gaps."]],
	["/end", "event", ["lh:session-conclude", { chatId: "chat_test" }]],
	["/handout", "event", ["lh:handout-open", { chatId: "chat_test" }]],
	["/notes", "start", ["notes"]], ["/practice", "start", ["practice"]],
	["/export", "exportMarkdown", []], ["/side help me", "side", ["help me"]],
	["/model", "model", []], ["/think high", "think", ["high"]],
	["/rename New title", "rename", ["New title"]], ["/new", "newSession", []],
	["/stop", "stop", []], ["/retry", "retry", []], ["/find fractions", "find", ["fractions"]],
	["/course", "course", []], ["/shortcuts", "shortcuts", []], ["/help", "help", []],
];
for (const [command, action, args] of cases) test(`${command} routes to ${action}`, () => {
	const f = fixture(command === "/stop" ? { busy: true } : {});
	assert.equal(runSlashCommand(command, f.actions), true);
	assert.deepEqual(f.calls, [{ action, args }]);
});
test("every registered command has a handler assertion", () => {
	assert.deepEqual(cases.map(([text]) => text.split(" ")[0]!.slice(1)).sort(), SLASH_COMMANDS.map(c => c.name).sort());
});
test("practice next is a next input, pending-question hint opens the nudge", () => {
	const f = fixture({ kind: "practice" });
	runSlashCommand("/next", f.actions);
	assert.deepEqual(f.calls, [{ action: "send", args: [{ type: "next" }] }]);
	const q = fixture({ hasPendingQuestion: true });
	runSlashCommand("/hint", q.actions);
	assert.deepEqual(q.calls, [{ action: "hint", args: [] }]);
	runSlashCommand("/next", q.actions);
	assert.equal(q.calls[1]!.action, "notice");
	for (const overrides of [{ kind: "practice" as const }, { kind: "notes" as const }, { concluded: true }]) {
		const nonTeach = fixture(overrides);
		runSlashCommand("/end", nonTeach.actions);
		assert.equal(nonTeach.calls.length, 1);
		assert.equal(nonTeach.calls[0]!.action, "notice");
	}
});
test("missing required arguments produce a hint rather than an action", () => {
	for (const command of ["/rename", "/think"]) {
		const f = fixture(); runSlashCommand(command, f.actions);
		assert.equal(f.calls[0]!.action, "notice");
	}
});
test("literal and escaped drafts are never mistaken for commands", () => {
	const f = fixture();
	for (const text of ["normal text", " /plan", "//foo", "/unknown"]) assert.equal(runSlashCommand(text, f.actions), false);
	assert.equal(slashLiteral("//foo"), "/foo");
	assert.equal(slashLiteral("normal text"), "normal text");
	assert.equal(slashLiteral(" //foo"), " //foo");
	assert.deepEqual(f.calls, []);
});
