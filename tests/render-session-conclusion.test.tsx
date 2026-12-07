import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionProgress } from "../components/session-progress.tsx";
import { PlanPopup } from "../components/plan-block.tsx";
import { SessionCompleteCard } from "../components/artifacts/session-complete-card.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { AppearanceProvider } from "../components/settings/appearance.tsx";
import { DEFAULT_THEME } from "../src/core/themes.ts";
import { syntheticSession, call } from "./fixtures/session-conclusion/synthetic.ts";
import { projectView } from "../src/core/view.ts";
import { sessionProgress } from "../src/core/session-progress.ts";
import { ChatActionsContext } from "../components/chat.tsx";

const fixture = syntheticSession(), view = projectView(fixture.messages);
const conclusion = { at: "2026-01-01", by: "learner" as const, skippedNodeIds: ["topic-2"] };
const actions = { onEnd() {}, onReopen() {}, onHandout() {} };
test("concluded progress label reads complete and 100%, with reopen and handout controls", () => {
	const html = renderToStaticMarkup(<SessionProgress progress={sessionProgress("teach", fixture.tree, view, false, undefined, conclusion)} concluded {...actions} />);
	assert.match(html, /Session complete/); assert.match(html, /aria-valuenow="100"/);
	assert.match(html, /Reopen/); assert.match(html, /Make handout/); assert.doesNotMatch(html, /In progress|End session/);
	const open = renderToStaticMarkup(<SessionProgress progress={sessionProgress("teach", fixture.tree, view)} {...actions} />);
	assert.match(open, /End session/);
});
test("concluded popup derives covered/skipped from the transcript plan and removes the current node", () => {
	const render = (complete: boolean) => renderToStaticMarkup(<InteractionLayersProvider><AppearanceProvider initialAppearance={undefined} initialTheme={DEFAULT_THEME}><PlanPopup messages={view} onClose={() => {}} conclusion={complete ? conclusion : undefined} {...actions} /></AppearanceProvider></InteractionLayersProvider>);
	const html = render(true);
	assert.match(html, /Session complete/); assert.match(html, /Reopen/); assert.match(html, /Make handout/);
	assert.match(html, /data-testid="plan-node-synthesis" data-status="covered"/);
	assert.match(html, /data-testid="plan-node-topic-2" data-status="skipped"/);
	assert.doesNotMatch(html, /data-status="current"|In progress/);
	assert.match(render(false), /End session/);
});
test("successful native tool result projects into the compact Session complete card; refusal is never presented as complete", () => {
	const native = [...fixture.messages, call("finish", "conclude_session", { summary: "We covered the synthetic lesson." }), { id: "finish-result", role: "toolResult" as const, toolCallId: "call-finish", toolName: "conclude_session", timestamp: 3, isError: false, content: [{ type: "text" as const, text: "Saved" }], details: { ok: true, conclusion } }];
	const part = projectView(native).flatMap(m => m.parts).find(p => p.type === "tool-conclude_session")!;
	const html = renderToStaticMarkup(<ChatActionsContext.Provider value={{ chatId: fixture.id, syncFromServer: async () => {}, sendText() {}, openSetup() {} }}><SessionCompleteCard part={part} /></ChatActionsContext.Provider>);
	assert.match(html, /data-testid="session-complete-card"/); assert.match(html, /We covered the synthetic lesson/);
	assert.match(html, /Reopen/); assert.match(html, /Make handout/);
	const refused = renderToStaticMarkup(<SessionCompleteCard part={{ state: "output-available", output: { ok: false, error: "Question still open" } }} />);
	assert.match(refused, /Question still open/); assert.doesNotMatch(refused, /Session complete/);
});
