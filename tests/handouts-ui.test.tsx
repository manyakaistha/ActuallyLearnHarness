import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { HandoutForm } from "../components/handouts.tsx";

const dom = parseHTML("<html><body></body></html>");
const globals = { window: dom.window, document: dom.document, navigator: { userAgent: "fixture" }, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true };
const originalClick = dom.window.HTMLElement.prototype.click;
dom.window.HTMLElement.prototype.click = function () {
	if (this instanceof dom.window.HTMLInputElement && this.type === "checkbox") this.checked = !this.checked;
	originalClick.call(this);
};
const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
after(() => { dom.window.HTMLElement.prototype.click = originalClick; for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });

test("dialog scope and multi-select send exact selected sessions and whole-course scope", async () => {
	const host = dom.document.createElement("div"); dom.document.body.appendChild(host);
	const root = createRoot(host);
	const inputs: unknown[] = [];
	const sessions = [{ id: "a", title: "Power rule", kind: "teach", createdAt: "2026-12-01", courseId: "crs_math", coverage: "1 / 2 topics covered" }, { id: "b", title: "Practice", kind: "practice", createdAt: "2026-12-02", courseId: "crs_math", coverage: "2 / 2 problems completed" }, { id: "c", title: "Other subject", kind: "teach", createdAt: "2026-12-03", courseId: "crs_other", coverage: "Planning topics…" }];
	await act(async () => { root.render(<HandoutForm seed={{ chatId: "a", courseId: "crs_math" }} sessions={sessions} courses={[{ id: "crs_math", name: "Math" }]} busy={false} failure="" onGenerate={input => inputs.push(input)} onClose={() => {}} />); });
	const scope = host.querySelector<HTMLSelectElement>('[aria-label="Handout scope"]')!;
	const generate = () => [...host.querySelectorAll("button")].find(b => b.textContent === "Generate")!;
	await act(async () => { generate().click(); });
	assert.deepEqual(inputs.pop(), { chatIds: ["a"], courseId: "crs_math", template: "revision", density: "Structured Summary" });
	const choose = async (value: string) => { await act(async () => { Object.defineProperty(scope, "value", { configurable: true, value }); scope.dispatchEvent(new dom.window.Event("change", { bubbles: true })); }); };
	await choose("selected");
	assert.match(host.textContent!, /1 \/ 2 topics covered/); assert.match(host.textContent!, /2026-12-02 · practice/);
	assert.equal(host.querySelectorAll('[type="checkbox"]').length, 2);
	const checkbox = host.querySelector<HTMLInputElement>('[aria-label="Practice"]')!;
	await act(async () => { checkbox.click(); });
	await act(async () => { generate().click(); });
	assert.deepEqual(inputs.pop(), { chatIds: ["a", "b"], courseId: "crs_math", template: "revision", density: "Structured Summary" });
	await choose("course");
	assert.equal(host.querySelectorAll('[type="checkbox"]').length, 0);
	assert.match(host.textContent!, /2 original sessions/);
	await act(async () => { generate().click(); });
	assert.deepEqual(inputs.pop(), { courseId: "crs_math", template: "revision", density: "Structured Summary" });
	await act(async () => root.unmount()); host.remove();
});
