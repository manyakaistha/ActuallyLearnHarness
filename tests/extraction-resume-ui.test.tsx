import React, { act } from "react";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { CoverageMenuBlock } from "../components/extraction-coverage.tsx";

test("accepted extraction polls the admitted run, surfaces failure, and reports active-turn refusal", async () => {
 const saved = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
 const dom = parseHTML("<html><body><div id='root'></div></body></html>");
 Object.assign(globalThis, { React, window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
 let poll: (() => void) | undefined;
 let error: string | undefined;
 let running = false;
 const coverage = {totalMessages: 5, coveredCount: 2, uncoveredCount: 3, coveredTokens: 100, uncoveredTokens: 200, running: false, lastFoldedAt: null};
 globalThis.fetch = async (input) => {
  if (String(input).includes("/coverage/extract")) { running = true; return Response.json({started: true}, {status: 202}); }
  return Response.json({coverage: {...coverage, running, lastError: error}});
 };
 globalThis.setInterval = ((callback: () => void) => { poll = callback; return 1; }) as unknown as typeof setInterval;
 globalThis.clearInterval = (() => {}) as typeof clearInterval;
 const root = createRoot(dom.document.getElementById("root")!);
 try {
  await act(async () => { root.render(<CoverageMenuBlock chatId="fixture" />); });
  const button = dom.document.querySelector("button")!;
  await act(async () => { button.click(); });
  assert.equal(button.textContent, "Restart Extraction", "202 has already admitted a cancellable run");
  assert.ok(poll, "pending state keeps the refresh timer alive");
  error = "background use disabled";
  running = false;
  await act(async () => { poll!(); });
  assert.match(dom.document.body.textContent!, /background use disabled/);
  assert.equal(button.hasAttribute("disabled"), false, "failure restores one-click retry");
  globalThis.fetch = async (input) => String(input).includes("/coverage/extract")
   ? Response.json({error: "Wait for the active turn to finish before extracting", code: "turn_running"}, {status: 409})
   : Response.json({coverage});
  await act(async () => { button.click(); });
  assert.match(dom.document.body.textContent!, /Wait for the active turn/);
  assert.equal(button.hasAttribute("disabled"), false);
 } finally {
  await act(async () => root.unmount());
  Object.assign(globalThis, saved);
 }
});
