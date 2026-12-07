import type { Dossier } from "./contracts/paper.ts";
import type { PlanTree } from "./contracts/plan.ts";
import type { LhMessage } from "./native-messages.ts";
import { projectView, type LhViewMessage } from "./view.ts";
import { posedPluginQuestionOfPart } from "./tool-parts.ts";

/** Transcript contact, not mastery: a tagged question touches its dossier item.
 * Keep historical tags through plan rewrites; the transcript is the evidence. */
export function paperCoverage(_tree: PlanTree | null | undefined, messages: readonly LhMessage[] | readonly LhViewMessage[], dossier: Dossier): { required: string[]; touched: string[]; touchedAny: string[]; uncovered: string[] } {
	const required = [
		...dossier.claims.filter(c => c.kind === "main"), ...dossier.components,
		...dossier.experiments, ...dossier.limitations.filter(l => l.stated),
	].map(item => item.id);
	const view = messages.length && "parts" in messages[0]! ? messages as readonly LhViewMessage[] : projectView(messages as LhMessage[]);
	const tags: string[] = [];
	for (const message of view) {
		if (message.role !== "assistant") continue;
		for (const part of message.parts) {
			const snapshot = posedPluginQuestionOfPart(part);
			if (part.pluginQuestion !== undefined ? snapshot?.variant !== "teach" : part.type !== "tool-quiz" && part.type !== "tool-explain") continue;
			const nodeId = ((snapshot?.input ?? part.input) as { nodeId?: unknown } | undefined)?.nodeId;
			if (typeof nodeId === "string") tags.push(nodeId);
		}
	}
	const isTouched = (id: string) => tags.some(tag => tag.startsWith(`${id.toLowerCase()}-`));
	const touched = required.filter(isTouched);
	// Every dossier item the transcript touched, required or not (supporting
	// claims, equations, ablations…): what the paper panel ticks.
	const touchedAny = [
		...dossier.claims, ...dossier.components, ...dossier.equations, ...dossier.figures,
		...dossier.experiments, ...dossier.ablations, ...dossier.limitations, ...dossier.prerequisites,
	].map(item => item.id).filter(isTouched);
	return { required, touched, touchedAny, uncovered: required.filter(id => !touched.includes(id)) };
}
