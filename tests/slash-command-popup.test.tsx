import React, { act, useRef, useState } from "react";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot, type Root } from "react-dom/client";
import { Composer } from "../components/composer";
import { useSlashCommands } from "../components/use-slash-commands";
import { InteractionLayersProvider, useInteractionLayers, type InteractionLayersController } from "../components/interaction-layers";
import type { SlashContext } from "../src/core/slash-commands";

let root: Root | undefined;
let cleanup: (() => void) | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; cleanup?.(); });

async function fixture(context: Partial<SlashContext> = {}, textAccepted = true) {
	const { window, document } = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	let focused = document.body;
	Object.defineProperty(document, "activeElement", { get: () => focused });
	window.HTMLElement.prototype.focus = function () { focused = this; };
	window.HTMLElement.prototype.scrollIntoView = () => {};
	window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 700, top: 700, left: 0, right: 600, bottom: 740, width: 600, height: 40, toJSON() {} });
	const style = (element: HTMLElement) => ({ display: element.style.display || "block", visibility: element.style.visibility || "visible", opacity: "1" });
	Object.assign(window, { innerWidth: 1200, innerHeight: 900, getComputedStyle: style });
	const storage = new Map<string, string>();
	const globals = { sessionStorage: { setItem: (key: string, value: string) => { storage.set(key, value); }, getItem: (key: string) => storage.get(key) ?? null, removeItem: (key: string) => { storage.delete(key); } }, React, window, document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement,
		Element: window.Element, Node: window.Node, CustomEvent: window.CustomEvent, getComputedStyle: style,
		requestAnimationFrame: () => 1, cancelAnimationFrame: () => {}, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	cleanup = () => { for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } };
	const calls: unknown[] = [];
	let controller!: InteractionLayersController;
	let setDraft!: (draft: string) => void;
	function Harness() {
		controller = useInteractionLayers();
		const [value, setValue] = useState(""); setDraft = setValue;
		const ref = useRef<HTMLDivElement>(null);
		const slash = useSlashCommands({ chatId: "chat_test", title: "Fractions", courseId: "course_test", clear: () => setValue(""), restore: text => setValue(value => value || text),
			context: { kind: "teach", busy: false, hasPlan: true, hasPendingQuestion: false, nextReady: false, retryable: true, ...context },
			text: text => { calls.push(text); return textAccepted; }, send: input => calls.push(input), plan: () => calls.push("plan"), hint: () => calls.push("hint"), side: text => calls.push(["side", text]), rename: text => calls.push(["rename", text]), stop: () => calls.push("stop"), retry: () => calls.push("retry"), navigate: href => calls.push(href),
		});
		return <>{slash.ui}<Composer value={value} onChange={setValue} onSend={() => { if (!slash.submit(value)) calls.push(value); }} onStop={() => calls.push("stop")} busy={!!context.busy} canSend={!!value} inputRef={ref} slashCommands={slash} /></>;
	}
	root = createRoot(document.getElementById("root")!);
	await act(async () => { root!.render(<InteractionLayersProvider><Harness /></InteractionLayersProvider>); });
	const editor = document.querySelector<HTMLElement>('[role="textbox"]')!;
	const type = async (text: string) => { await act(async () => { setDraft(text); }); editor.focus(); };
	const key = async (key: string, extra = {}) => {
		const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key, ...extra });
		await act(async () => { controller.captureKeyDown(event as unknown as KeyboardEvent); editor.dispatchEvent(event); });
		return event;
	};
	return { document, window, editor, type, key, calls, focused: () => focused };
}

test("slash popup lists, filters, walks, completes and claims one Escape layer", async () => {
	const f = await fixture();
	await f.type("/");
	assert.ok(f.document.querySelector('[role="listbox"]'));
	assert.equal(f.focused(), f.editor, "menu does not steal editor focus");
	assert.match(f.editor.getAttribute("aria-activedescendant")!, /-plan$/);
	await f.key("ArrowDown");
	assert.match(f.editor.getAttribute("aria-activedescendant")!, /-progress$/);
	await f.key("ArrowUp");
	assert.match(f.editor.getAttribute("aria-activedescendant")!, /-plan$/);
	await f.type("/pla");
	assert.equal(f.document.querySelectorAll('[role="option"]').length, 1);
	await f.key("Tab");
	assert.equal(f.document.querySelector('[role="listbox"]'), null);
	await f.key("Enter");
	assert.deepEqual(f.calls, ["plan"]);
	await f.type("/");
	const escape = await f.key("Escape");
	assert.equal(escape.defaultPrevented, true);
	assert.equal(f.document.querySelector('[role="listbox"]'), null);
	assert.deepEqual(f.calls, ["plan"], "Escape never stops the underlying turn");
});

test("Enter runs a suggestion; argument commands complete before submitting", async () => {
	const f = await fixture();
	await f.type("/pla"); await f.key("Enter");
	assert.deepEqual(f.calls, ["plan"]);
	await f.type("/skip"); await f.key("Enter");
	assert.equal(f.document.querySelector('[role="listbox"]'), null);
	assert.deepEqual(f.calls, ["plan"]);
	await f.type("/skip fractions"); await f.key("Enter");
	assert.deepEqual(f.calls, ["plan", "Skip ahead to fractions."]);
});

test("normal Enter, Shift+Enter, IME and escaped text keep their behavior", async () => {
	const f = await fixture();
	await f.type("ordinary text"); await f.key("Enter", { shiftKey: true });
	assert.deepEqual(f.calls, []);
	await f.key("Enter");
	await f.type("//foo"); await f.key("Enter");
	assert.deepEqual(f.calls, ["ordinary text", "/foo"]);
	await f.type("/plan"); await f.key("Enter", { isComposing: true });
	assert.deepEqual(f.calls, ["ordinary text", "/foo"]);
	await f.key("Enter"); assert.deepEqual(f.calls, ["ordinary text", "/foo", "plan"]);
});

test("contract events carry the current chatId and unknown hint appears once", async () => {
	const f = await fixture();
	const events: unknown[] = [];
	for (const name of ["lh:session-conclude", "lh:handout-open"]) f.window.addEventListener(name, event => events.push([name, (event as CustomEvent).detail]));
	for (const command of ["/end", "/handout"]) { await f.type(command); await f.key("Enter"); }
	assert.deepEqual(events, [["lh:session-conclude", { chatId: "chat_test" }], ["lh:handout-open", { chatId: "chat_test" }]]);
	await f.type("/unknown"); await f.key("Enter");
	assert.match(f.document.querySelector('[role="status"]')!.textContent!, /Unknown slash command/);
	await act(async () => { f.document.querySelector<HTMLElement>('[aria-label="Dismiss command hint"]')!.click(); });
	await f.type("/another"); await f.key("Enter");
	assert.equal(f.document.querySelector('[role="status"]'), null);
	assert.deepEqual(f.calls, ["/unknown", "/another"]);
});

test("send button executes a command while its suggestions own focus", async () => {
	const f = await fixture(); await f.type("/plan");
	await act(async () => { f.document.querySelector<HTMLElement>('[aria-label="Send"]')!.click(); });
	// linkedom does not synthesize native form submission after button.click().
	await act(async () => { f.document.querySelector('form')!.dispatchEvent(new f.window.Event("submit", { bubbles: true, cancelable: true })); });
	assert.deepEqual(f.calls, ["plan"]);
});

test("hook dispatches the existing UI events with the supplied find query", async () => {
	const f = await fixture(); const events: unknown[] = [];
	for (const name of ["lh:session-progress-open", "lh:kbd-find", "lh:kbd-open-model-picker", "lh:course-picker-open", "lh:kbd-cheat-sheet"]) {
		f.window.addEventListener(name, event => events.push([name, (event as CustomEvent).detail]));
	}
	for (const command of ["/progress", "/find fractions", "/model", "/course", "/shortcuts", "/new"]) { await f.type(command); await f.key("Enter"); }
	assert.deepEqual(events, [["lh:session-progress-open", { chatId: "chat_test" }], ["lh:kbd-find", { text: "fractions" }], ["lh:kbd-open-model-picker", undefined], ["lh:course-picker-open", undefined], ["lh:kbd-cheat-sheet", undefined]]);
	assert.deepEqual(f.calls, ["/chat/new"]);
});

test("thinking changes retain the session model and announce only a successful write", async () => {
	const originalFetch = globalThis.fetch;
	try {
		const f = await fixture(); const requests: unknown[] = [], saved: unknown[] = [];
		f.window.addEventListener("lh:settings-saved", event => saved.push((event as CustomEvent).detail));
		globalThis.fetch = async (url, init) => {
			requests.push([url, init?.body]);
			return Response.json(init ? { settings: { model: { provider: "test", id: "model" }, thinkingLevel: "high" } } : { settings: { model: { provider: "test", id: "model" } } });
		};
		await f.type("/think high"); await f.key("Enter");
		assert.deepEqual(requests, [["/api/chats/chat_test", undefined], ["/api/chats/chat_test/settings", JSON.stringify({ model: { provider: "test", id: "model" }, thinkingLevel: "high" })]]);
		assert.deepEqual(saved, [{ section: "models" }]);
		assert.match(f.document.querySelector('[role="status"]')!.textContent!, /Thinking level: high/);
	} finally { globalThis.fetch = originalFetch; }
});

test("new notes and practice sessions use the current session's course", async () => {
	const originalFetch = globalThis.fetch;
	try {
		const f = await fixture(); const requests: unknown[] = [];
		globalThis.fetch = async (url, init) => { requests.push([url, JSON.parse(init!.body as string)]); return Response.json({ id: `chat_new_${requests.length}` }); };
		for (const command of ["/notes", "/practice"]) { await f.type(command); await f.key("Enter"); }
		assert.deepEqual(requests, [["/api/chats", { kind: "notes", courseId: "course_test", title: "Quick notes on Fractions" }], ["/api/chats", { kind: "practice", courseId: "course_test", title: "Practice Fractions" }]]);
		assert.deepEqual(f.calls, ["/chat/chat_new_1", "/chat/chat_new_2"]);
	} finally { globalThis.fetch = originalFetch; }
});

test("a refused text send restores the original command or escaped draft", async () => {
	const f = await fixture({}, false);
	await f.type("/skip fractions"); await f.key("Enter");
	assert.match(f.editor.textContent!, /\/skip fractions/);
	await f.type("//plan"); await f.key("Enter");
	assert.match(f.editor.textContent!, /\/\/plan/);
	await f.type("/unknown"); await f.key("Enter");
	assert.match(f.editor.textContent!, /\/unknown/);
	assert.equal(f.document.querySelector('[role="status"]'), null, "refused unknown command does not claim it was sent");
	assert.deepEqual(f.calls, ["Skip ahead to fractions.", "/plan", "/unknown"]);
});

test("dismissed popup reopens after clearing or changing away from the dismissed draft", async () => {
	const f = await fixture();
	await f.type("/");
	await f.key("Escape");
	assert.equal(f.document.querySelector('[role="listbox"]'), null);
	await f.type("");
	await f.type("/");
	assert.ok(f.document.querySelector('[role="listbox"]'), "popup reopens on / after clearing");
	await f.type("/skip"); await f.key("Enter");
	assert.equal(f.document.querySelector('[role="listbox"]'), null);
	await f.type("/skip fractions"); await f.key("Enter");
	await f.type("/skip");
	assert.ok(f.document.querySelector('[role="listbox"]'), "popup reopens on /skip in a later draft");
	await f.type("/pla"); await f.key("Tab");
	assert.equal(f.document.querySelector('[role="listbox"]'), null);
	await f.key("Enter");
	await f.type("/pla");
	assert.ok(f.document.querySelector('[role="listbox"]'), "popup reopens on /pla after a completed command submits");
});

test("thinking accepts max and case-insensitive levels, and bare /find preserves retained query", async () => {
	const originalFetch = globalThis.fetch;
	try {
		const f = await fixture(); const requests: unknown[] = [];
		const findEvents: unknown[] = [];
		f.window.addEventListener("lh:kbd-find", event => findEvents.push((event as CustomEvent).detail));
		globalThis.fetch = async (url, init) => {
			requests.push([url, init?.body]);
			const level = init?.body ? (JSON.parse(init.body as string) as { thinkingLevel?: string }).thinkingLevel : undefined;
			return Response.json(init ? { settings: { model: { provider: "test", id: "model" }, thinkingLevel: level } } : { settings: { model: { provider: "test", id: "model" } } });
		};
		await f.type("/think MAX"); await f.key("Enter");
		assert.deepEqual(requests, [["/api/chats/chat_test", undefined], ["/api/chats/chat_test/settings", JSON.stringify({ model: { provider: "test", id: "model" }, thinkingLevel: "max" })]]);
		assert.match(f.document.querySelector('[role="status"]')!.textContent!, /Thinking level: max/);
		await f.type("/find"); await f.key("Enter"); await f.key("Enter");
		assert.deepEqual(findEvents, [undefined]);
	} finally { globalThis.fetch = originalFetch; }
});
