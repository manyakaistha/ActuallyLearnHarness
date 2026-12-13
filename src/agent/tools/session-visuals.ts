import { Type, type Static } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ChatRecord, EmbeddedVisualDetails } from "../../core/contracts.ts";
import type { ChatStore } from "../../core/ports.ts";
import { collectSessionVisuals } from "../../core/session-digest.ts";
import { withArgumentHeal } from "./heal.ts";

export interface EmbedSessionVisualContext {
	chatId: string;
	chatStore: Pick<ChatStore, "getChat" | "saveImageSnapshot">;
	sourceChatIds: readonly string[];
}

export const embedSessionVisualInputSchema = Type.Object({
	visualRef: Type.String({
		minLength: 1,
		description: "The visual reference id from <session-evidence> (for example, 'V1' or 'V2').",
	}),
	caption: Type.Optional(
		Type.String({
			description: "Optional concise caption explaining what this figure illustrates in the handout.",
		}),
	),
});

export type EmbedSessionVisualInput = Static<typeof embedSessionVisualInputSchema>;

/**
 * Handout-only tool that embeds an existing visual or image from the
 * source session(s) into the notes chat and copies any referenced
 * imageSnapshot so rendering and markdown export stay self-contained.
 */
export function createEmbedSessionVisualTool(
	ctx: EmbedSessionVisualContext,
): AgentTool<typeof embedSessionVisualInputSchema> {
	return withArgumentHeal({
		name: "embed_session_visual",
		label: "embed_session_visual",
		description:
			"Embed an existing figure, animation, or learner image from the source session evidence into the handout by its visualRef (e.g. 'V1'). " +
			"Use this at the exact section where the visual belongs instead of redrawing it from scratch.",
		parameters: embedSessionVisualInputSchema,
		execute: async (_toolCallId, input: EmbedSessionVisualInput, signal) => {
			if (signal?.aborted) throw new Error("Operation aborted");
			const sourceRecords: ChatRecord[] = [];
			const seen = new Set<string>();
			for (const id of ctx.sourceChatIds) {
				if (seen.has(id)) continue;
				seen.add(id);
				const record = ctx.chatStore.getChat(id);
				if (record) sourceRecords.push(record);
			}
			const visuals = collectSessionVisuals(sourceRecords);
			const needle = input.visualRef.trim().toUpperCase();
			const entry = visuals.find((v) => v.ref.toUpperCase() === needle);
			if (!entry) {
				const available = visuals.length > 0 ? visuals.map((v) => v.ref).join(", ") : "none";
				const error = `Unknown session visualRef "${input.visualRef}". Available visualRefs: ${available}.`;
				return {
					content: [{ type: "text", text: error }],
					isError: true,
					details: { ok: false, error },
				};
			}

			const snapshotId = entry.imageSnapshotId;
			if (snapshotId) {
				const sourceRecord = sourceRecords.find((r) => r.id === entry.sourceChatId);
				const snapshot = sourceRecord?.imageSnapshots?.[snapshotId];
				if (snapshot) {
					ctx.chatStore.saveImageSnapshot(ctx.chatId, snapshotId, snapshot);
				}
			}

			const trimmedCaption = input.caption?.trim() ? input.caption.trim() : undefined;
			const details: EmbeddedVisualDetails = {
				visualRef: entry.ref,
				sourceChatId: entry.sourceChatId,
				sourceMessageId: entry.messageId,
				...(trimmedCaption !== undefined ? { caption: trimmedCaption } : {}),
				kind: entry.kind,
				...(entry.kind === "visual" && entry.visualResult ? { visual: entry.visualResult } : {}),
				...(entry.kind === "image" && entry.image ? { image: entry.image } : {}),
			};
			return {
				content: [
					{
						type: "text",
						text: `Embedded session visual ${entry.ref} into the handout. Reference it directly in your surrounding notes.`,
					},
				],
				details,
			};
		},
	});
}
