import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { installModalDom } from "./modal-dom.ts";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { ModelControl } from "../components/model-picker.tsx";
import { notifySettingsSaved } from "../components/settings-signal.ts";

test("provider selection remembers models and automatically recovers after disconnect", async () => {
 const dom = parseHTML("<html><body><div id='root'></div></body></html>");
 const previous = new Map<string, PropertyDescriptor | undefined>();
 let catalog = [model("one", "a"), model("one", "b"), model("two", "auto")];
 let settings = { strong: { model: { provider: "one", id: "b" }, thinkingLevel: "high" } };
 const writes: typeof settings[] = [];
 const fetchFixture = async (url: string, init?: RequestInit) => {
  if (url === "/api/models") return Response.json({ models: catalog, providers: [], defaults: null, slots: {} });
  if (url === "/api/settings") return Response.json({ settings: { models: settings } });
  if (url === "/api/settings/models") { settings = JSON.parse(init!.body as string); settings.strong.thinkingLevel = "off"; writes.push(structuredClone(settings)); return Response.json({ settings: { models: settings } }); }
  throw new Error(`Unexpected request ${url}`);
 };
 for (const [key, value] of Object.entries({ React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true, fetch: fetchFixture, localStorage: { getItem: () => null, setItem() {} } })) {
  previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
 }
 installModalDom(dom);
 dom.window.HTMLElement.prototype.scrollIntoView = () => {};
 Object.assign(dom.window, { getSelection: () => ({anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0}) });
 const root = createRoot(dom.document.getElementById("root")!);
 const byTest = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
 const click = async (id: string) => { assert(byTest(id)); await act(async () => byTest(id).click()); };
 try {
  await act(async () => root.render(<InteractionLayersProvider><ModelControl /></InteractionLayersProvider>));
  await click("stats-provider");
  assert.match(byTest("provider-option-one").textContent!, /one \(2 models\)/);
  const search = byTest("provider-search");
  for (const key of ["ArrowDown", "ArrowDown", "Enter"]) await act(async () => {
   const event = new window.Event("keydown", { bubbles: true, cancelable: true });
   Object.assign(event, { key }); search.dispatchEvent(event);
  });
  assert.deepEqual(writes.at(-1)?.strong, { model: { provider: "two", id: "auto" }, thinkingLevel: "off" });
  assert.match(byTest("stats-thinking").textContent!, /off/);
  await click("stats-provider"); await click("provider-option-one");
  assert.equal(writes.at(-1)?.strong.model.id, "b");
  catalog = [model("two", "auto")];
  await act(async () => notifySettingsSaved("keys"));
  assert.equal(writes.length, 3, "disconnect selects an available fallback");
  assert.equal(writes.at(-1)?.strong.model.provider, "two");
  assert.doesNotMatch(byTest("stats-model").textContent!, /unavailable/);
  catalog = [];
  await act(async () => notifySettingsSaved("keys"));
  assert.match(byTest("stats-model").textContent!, /unavailable/);
  assert.equal(writes.length, 3, "an empty catalog does not force a write");
 } finally {
  await act(async () => root.unmount());
  for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as Record<string, unknown>)[key]; }
 }
});
function model(provider: string, id: string) { return { provider, id, name: id, reasoning: false, input: ["text"], supportedLevels: ["off"], cost: null, contextWindow: null, maxTokens: null }; }
