import React, { act } from "react";
import assert from "node:assert/strict";
import { test, afterEach } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot, type Root } from "react-dom/client";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { WisprFlowSection } from "../components/settings/wispr-flow-section.tsx";
import { WisprFlowImportDialog } from "../components/wispr-flow-import-dialog.tsx";
import type { WisprFlowStatus } from "../src/core/contracts/wispr-flow.ts";

let root: Root | undefined;
let cleanup = () => {};
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; await new Promise(resolve => setTimeout(resolve, 10)); cleanup(); });
function fixture(fetcher: typeof fetch) {
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	const prototype = dom.window.HTMLElement.prototype;
	const focus = prototype.focus, click = prototype.click;
	Object.assign(prototype, { attachEvent() {}, detachEvent() {} });
	prototype.focus = function () {};
	prototype.click = function () { if (this instanceof dom.window.HTMLInputElement && this.type === "checkbox") this.checked = !this.checked; click.call(this); };
	const style = () => ({ display: "block", visibility: "visible", position: "static", overflow: "visible", paddingLeft: "0px", paddingRight: "0px", marginLeft: "0px", marginRight: "0px", borderLeftWidth: "0px", borderRightWidth: "0px" });
	const globals = { React, window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, HTMLInputElement: dom.window.HTMLInputElement, MutationObserver: dom.window.MutationObserver, CustomEvent: dom.window.CustomEvent, Event: dom.window.Event, NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 }, getComputedStyle: style, IS_REACT_ACT_ENVIRONMENT: true, fetch: fetcher };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	Object.assign(dom.window, { getComputedStyle: style, innerWidth: 1200, open() {} });
	cleanup = () => { prototype.focus = focus; prototype.click = click; for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } };
	root = createRoot(dom.document.querySelector("#root")!);
	return {
		dom,
		render: async (element: React.ReactNode) => { await act(async () => root!.render(<InteractionLayersProvider>{element}</InteractionLayersProvider>)); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); }); },
		button: (label: string) => [...dom.document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === label)!,
	};
}
const disconnected: WisprFlowStatus = { connected: false, connecting: false, serverUrl: "https://api.wisprflow.ai/connect/mcp", tools: [], expiresAt: null, hasRefreshToken: false, lastCheckedAt: null, error: null };
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

test("Wispr Flow settings connect explicitly and show connected actions", async () => {
	const posts: unknown[] = [];
	const f = fixture(async (_url, init) => {
		if (init?.method === "POST") { posts.push(JSON.parse(init.body as string)); return json({ authorizationUrl: "https://wispr.example/authorize", status: { ...disconnected, connected: true, tools: [{ name: "list_notes" }] } }); }
		return json(disconnected);
	});
	const opened: unknown[][] = []; f.dom.window.open = (...args: unknown[]) => { opened.push(args); return null; };
	await f.render(<WisprFlowSection />);
	assert.match(f.dom.document.body.textContent!, /Not connected/);
	await act(async () => f.button("Connect Wispr Flow").click());
	assert.deepEqual(posts, [{ action: "connect", serverUrl: disconnected.serverUrl }]);
	assert.deepEqual(opened, [["https://wispr.example/authorize", "_blank", "noopener,noreferrer"]]);
	assert.match(f.dom.document.body.textContent!, /Connected · 1 tools/);
	assert.ok(f.button("Browse & import notes…")); assert.ok(f.button("Disconnect"));
});

test("picker starts empty and imports only explicitly selected notes with transcripts", async () => {
	const posts: unknown[] = [], completed: unknown[] = [];
	const imported = { imported: [{ noteId: "a", title: "Power rule", filePath: "/sources/power.md", displayPath: "sources/wispr-flow/power.md", sourceId: "s", includedTranscript: true, updated: false }], errors: [] };
	const f = fixture(async (url, init) => {
		if (init?.method === "POST") { posts.push(JSON.parse(init.body as string)); return json(imported); }
		return String(url).includes("action=folders") ? json({ folders: [{ id: "math", name: "Math", noteCount: 2 }] }) : json({ notes: [{ id: "a", title: "Power rule", folderId: "math", folderName: "Math", snippet: "Derivatives" }, { id: "b", title: "Integration", folderId: "math" }] });
	});
	await f.render(<WisprFlowImportDialog open onClose={() => {}} courseId="course_math" courseName="Math" onImported={r => completed.push(r)} />);
	assert.equal(posts.length, 0); assert.equal(f.button("Import 0 selected").disabled, true);
	assert.match(f.dom.document.body.textContent!, /Saving to: Math/);
	await act(async () => f.dom.document.querySelector<HTMLInputElement>('[aria-label="Power rule"]')!.click());
	assert.equal(f.button("Import 1 selected").disabled, false);
	await act(async () => f.button("Import 1 selected").click());
	assert.deepEqual(posts, [{ noteIds: ["a"], includeTranscript: true, courseId: "course_math" }]);
	assert.deepEqual(completed, [imported]);
	assert.match(f.dom.document.body.textContent!, /Imported 1 notes/);
	assert.match(f.dom.document.body.textContent!, /sources\/wispr-flow\/power.md/); assert.ok(f.button("Done"));
});

test("disconnected picker polls browser sign-in then loads notes without selecting any", async () => {
	let connected = false, statusReads = 0;
	const f = fixture(async (url, init) => {
		if (init?.method === "POST") return json({ authorizationUrl: "https://wispr.example/authorize", status: { ...disconnected, connecting: true } });
		if (String(url) === "/api/integrations/wispr-flow") { statusReads++; connected = true; return json({ ...disconnected, connected: true }); }
		if (!connected) return new Response(JSON.stringify({ error: "Connect your account" }), { status: 401 });
		return String(url).includes("action=folders") ? json({ folders: [] }) : json({ notes: [{ id: "a", title: "Signed-in note" }] });
	});
	await f.render(<WisprFlowImportDialog open onClose={() => {}} />);
	assert.ok(f.button("Connect Wispr Flow"));
	await act(async () => f.button("Connect Wispr Flow").click());
	assert.match(f.dom.document.body.textContent!, /Waiting for browser sign-in/);
	await act(async () => { await new Promise(resolve => setTimeout(resolve, 2100)); });
	await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
	assert.equal(statusReads, 1);
	assert.ok(f.dom.document.querySelector('[aria-label="Signed-in note"]'));
	assert.equal(f.button("Import 0 selected").disabled, true);
});

test("entire folder selection is explicit and sends folderIds rather than truncating to shown notes", async () => {
	const posts: unknown[] = [];
	const f = fixture(async (url, init) => {
		if (init?.method === "POST") { posts.push(JSON.parse(init.body as string)); return json({ imported: [], errors: [{ folderId: "math", message: "Folder unavailable" }] }); }
		return String(url).includes("action=folders") ? json({ folders: [{ id: "math", name: "Math", noteCount: 75 }] }) : json({ notes: [{ id: "a", title: "Power rule", folderId: "math" }] });
	});
	await f.render(<WisprFlowImportDialog open onClose={() => {}} />);
	await act(async () => f.button("Math (75)").click());
	await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
	assert.equal(f.button("Import 0 selected").disabled, true);
	const entireFolder = [...f.dom.document.querySelectorAll("label")].find(label => label.textContent === "Select entire folder")!.querySelector<HTMLInputElement>("input")!;
	await act(async () => entireFolder.click());
	await act(async () => f.button("Import 75 selected").click());
	assert.deepEqual(posts, [{ noteIds: [], folderIds: ["math"], includeTranscript: true }]);
	assert.match(f.dom.document.body.textContent!, /Folder unavailable/);
});
