import React, { act } from "react";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { CoverageMenuBlock } from "../components/extraction-coverage.tsx";

test("resume keeps polling through delayed registration and surfaces failure", async () => {
 const saved = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
 const dom = parseHTML("<html><body><div id='root'></div></body></html>");
 Object.assign(globalThis, { React, window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
 let poll: (() => void) | undefined;
 let error: string | undefined;
 const coverage = {totalMessages: 5, coveredCount: 2, uncoveredCount: 3, coveredTokens: 100, uncoveredTokens: 200, running: false, lastFoldedAt: null};
 globalThis.fetch = async (input) => String(input).includes("/coverage/extract") ? Response.json({started: true}, {status: 202}) : Response.json({coverage: {...coverage, error}});
 globalThis.setInterval = ((callback: () => void) => { poll = callback; return 1; }) as unknown as typeof setInterval;
 globalThis.clearInterval = (() => {}) as typeof clearInterval;
 const root = createRoot(dom.document.getElementById("root")!);
 try {
  await act(async () => { root.render(<CoverageMenuBlock chatId="fixture" />); });
  const button = dom.document.querySelector("button")!;
  await act(async () => { button.click(); });
  assert.equal(button.hasAttribute("disabled"), true, "pre-registration read must preserve pending state");
  assert.ok(poll, "pending state keeps the refresh timer alive");
  error = "background use disabled";
  await act(async () => { poll!(); });
  assert.match(dom.document.body.textContent!, /background use disabled/);
  assert.equal(button.hasAttribute("disabled"), false, "failure restores one-click retry");
  globalThis.fetch = async (input) => String(input).includes("/coverage/extract")
   ? Response.json({error: "Wait for the active turn to finish before extracting"}, {status: 409})
   : Response.json({coverage});
  await act(async () => { button.click(); });
  assert.match(dom.document.body.textContent!, /Wait for the active turn/);
  assert.equal(button.hasAttribute("disabled"), false);
 } finally {
  await act(async () => root.unmount());
  Object.assign(globalThis, saved);
 }
});
