import { effectiveSettings, stores } from "./stores.ts";
import { extraction } from "./chat-handler.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { coverageOf } from "../core/coverage.ts";

/** One bounded startup sweep and periodic retry; never starts during an active turn. */
export function initializeAutoExtraction(): void {
	if (process.env.NODE_ENV === "test") return;
	const state = globalThis as typeof globalThis & { __lhAutoExtraction?: boolean };
	if (state.__lhAutoExtraction) return;
	state.__lhAutoExtraction = true;
	let busy = false;
	const sweep = async () => {
		if (busy) return;
		busy = true;
		try {
			for (const summary of stores.chatStore.listChats()) {
				const graph = effectiveSettings().graph;
				if (!graph.enabled || !graph.autoExtract) break;
				if (isTurnRunning(summary.id)) continue;
				const chat = stores.chatStore.getChat(summary.id);
				if (!chat || (chat.kind && chat.kind !== "teach")) continue;
				if (!coverageOf(chat.messages, stores.graphStore.readCoverage(), chat.id).uncoveredCount) continue;
				try { await extraction.runExtraction(chat.id); }
				catch { /* failure is exposed through chat coverage; retry next sweep */ }
			}
		} finally { busy = false; }
	};
	setTimeout(() => void sweep(), 5000).unref();
	setInterval(() => void sweep(), 60_000).unref();
}
