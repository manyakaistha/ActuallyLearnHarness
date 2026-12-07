import type { ChatRecord, SessionConclusion } from "./contracts/chat.ts";
import type { ChatStore } from "./ports.ts";
import { hasUnresolvedQuestion } from "./native-messages.ts";
import { emit } from "./events.ts";
import { derivePlanStatusesLh, planKey } from "./contracts/plan.ts";

export type SessionConclusionPreCheck = (record: ChatRecord) => { uncovered: string[] } | null;
// Next's route bundles share the registration within the server process.
const hooks = globalThis as typeof globalThis & { __lhConclusionPreCheck?: SessionConclusionPreCheck };
/** Register an optional server-side coverage guard. Returns a disposer. */
export function registerSessionConclusionPreCheck(check: SessionConclusionPreCheck): () => void {
	const previous = hooks.__lhConclusionPreCheck;
	hooks.__lhConclusionPreCheck = check;
	return () => { if (hooks.__lhConclusionPreCheck === check) hooks.__lhConclusionPreCheck = previous; };
}

export function concludeSession(chatStore: ChatStore, chatId: string, by: SessionConclusion["by"], input: { summary?: string; skippedNodeIds?: string[] }) {
	const record = chatStore.getChat(chatId);
	if (!record) return { ok: false as const, error: "Chat not found", status: 404 };
	if (record.kind && record.kind !== "teach") return { ok: false as const, error: "Only teaching sessions use session conclusion", status: 400 };
	if (record.conclusion) return { ok: false as const, error: "The session is already concluded. Reopen it before concluding again.", status: 409 };
	if (by === "teacher" && hasUnresolvedQuestion(record.messages)) return { ok: false as const, error: "A question is still open or unresolved. Resolve it before calling conclude_session.", status: 409 };
	const coverage = hooks.__lhConclusionPreCheck?.(record);
	const ids = new Set([...(record.tree?.nodes.map(n => n.id) ?? []), ...(coverage?.uncovered ?? [])]);
	const unknown = input.skippedNodeIds?.filter(id => !ids.has(id)) ?? [];
	if (unknown.length) return { ok: false as const, error: `Unknown node ids: ${unknown.join(", ")}`, status: 400 };
	const skipped = new Set(input.skippedNodeIds ?? []);
	const uncovered = coverage?.uncovered.filter(id => ![...skipped].some(skip => skip === id || skip.startsWith(`${id.toLowerCase()}-`))) ?? [];
	if (by === "teacher" && uncovered.length) return { ok: false as const, error: `Coverage is incomplete: ${uncovered.join(", ")}. Cover these items or ask the learner before skipping them.`, uncovered, status: 409 };
	// A learner can always stop. Preserve the unvisited plan nodes and the
	// dossier ids even when the teacher never authored a plan for them.
	if (by === "learner") {
		for (const id of uncovered) skipped.add(id);
		if (record.tree) {
			const statuses = derivePlanStatusesLh(record.tree, record.messages);
			for (const node of record.tree.nodes) if (!statuses.visited.has(node.id) && statuses.current !== node.id) skipped.add(node.id);
		}
	}
	// Dossier ids are accepted before a plan exists. When a map does exist,
	// also mark its corresponding nodes skipped so the map stays honest.
	if (record.paper) for (const node of record.tree?.nodes ?? []) {
		if ([...skipped].some(id => /^[CMEL][1-9]\d*$/.test(id) && node.id.startsWith(`${id.toLowerCase()}-`))) skipped.add(node.id);
	}
	const conclusion: SessionConclusion = { at: new Date().toISOString(), by, ...(input.summary ? { summary: input.summary } : {}), planKey: planKey(record.tree), ...(skipped.size ? { skippedNodeIds: [...skipped] } : {}) };
	chatStore.saveConclusion(chatId, conclusion);
	emit("record-changed", { chatId });
	emit("chats-changed", {});
	return { ok: true as const, conclusion };
}
