import { effectiveSettings, stores } from "./stores.ts";
import { extraction } from "./chat-handler.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { coverageOf } from "../core/coverage.ts";
import { subscribe } from "../core/events.ts";
import { createExtractionScheduler } from "./extraction-scheduler.ts";

/** The process registry is ephemeral; persisted coverage makes every boot resumable. */
export function initializeAutoExtraction(): void {
	if (process.env.NODE_ENV === "test") return;
	const state = globalThis as typeof globalThis & { __lhAutoExtraction?: boolean };
	if (state.__lhAutoExtraction) return;
	state.__lhAutoExtraction = true;
	const scheduler = createExtractionScheduler({
		chatIds: () => stores.chatStore.listChats().map(chat => chat.id),
		enabled: () => { const graph = effectiveSettings().graph; return graph.enabled && graph.autoExtract; },
		concurrency: () => effectiveSettings().agent.workerRequestConcurrency,
		eligible: (id) => {
			if (isTurnRunning(id)) return false;
			const chat = stores.chatStore.getChat(id);
			return !!chat && (!chat.kind || chat.kind === "teach") && coverageOf(chat.messages, stores.graphStore.readCoverage(), id).uncoveredCount > 0;
		},
		run: async (id, shouldContinue) => { await extraction.runExtraction(id, {shouldContinue}); },
		onError: (error) => console.error("[auto-extraction] background work paused:", error),
	});
	subscribe(event => { if (event.type === "turn-settled") scheduler.schedule(event.chatId); });
	setTimeout(() => { void scheduler.sweep(); }, 5000).unref();
	setInterval(() => { void scheduler.sweep(); }, 60_000).unref();
}
