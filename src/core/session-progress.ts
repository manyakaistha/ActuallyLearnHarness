import type { Dossier } from "./contracts/paper.ts";
import { paperCoverage } from "./paper-coverage.ts";
import type { SessionConclusion } from "./contracts/chat.ts";
import { conclusionAppliesTo, derivePlanStatuses, type PlanTree } from "./contracts/plan.ts";
import type { LhViewMessage } from "./view.ts";
import { posedPluginQuestionOfPart } from "./tool-parts.ts";

function anchorOf(message: LhViewMessage): string {
	return message.id;
}

export interface ProgressSection {
	id: string;
	title: string;
	state: "covered" | "current" | "remaining" | "skipped";
	messageId?: string;
}
export interface SessionProgress {
	label: string;
	covered: number;
	total: number;
	percent?: number;
	sections: ProgressSection[];
}

/** Coverage describes transcript checkpoints, never estimated mastery or message counts.
 * Only main-session messages belong here; side conversations have their own history. */
export function sessionProgress(kind: string | undefined, tree: PlanTree | null | undefined, messages: readonly LhViewMessage[], busy = false, practiceTarget?: number, conclusion?: SessionConclusion, paperDossier?: Dossier | null): SessionProgress {
	if (kind === "notes") {
		const sections: ProgressSection[] = [];
		for (const message of messages) {
			let fence: {char: string; length: number} | null = null;
			for (const part of message.parts) {
				if (message.role !== "assistant" || part.type !== "text" || typeof part.text !== "string") continue;
				for (const line of part.text.split("\n")) {
					const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
					if (marker) {
						const run = marker[1]!;
						if (!fence) fence = {char: run[0]!, length: run.length};
						else if (fence.char === run[0] && run.length >= fence.length && marker[2]!.trim() === "") fence = null;
						continue;
					}
					if (fence) continue;
					const heading = line.match(/^ {0,3}#{1,3}\s+(.+?)\s*#*\s*$/);
					if (heading) sections.push({id: `${message.id}-${sections.length}`, title: heading[1]!, state: busy ? "current" : "covered", messageId: anchorOf(message)});
				}
			}
		}
		const total = sections.length;
		return { label: total ? `${total} sections · ${busy ? "Generating…" : "Complete"}` : "Preparing notes…", covered: busy ? 0 : total, total, percent: total && !busy ? 100 : undefined, sections };
	}
	if (kind === "practice") {
		const sections: ProgressSection[] = [];
		for (const message of messages) for (const part of message.parts) {
			if ((part.type === "tool-problem" || part.pluginProblem) && (part.state === "output-available" || part.state === "input-available") && typeof part.toolCallId === "string" && !sections.some(s => s.id === part.toolCallId)) sections.push({ id: part.toolCallId, title: `Problem ${sections.length + 1}`, state: "current", messageId: anchorOf(message) });
			if (part.type === "tool-conclude" && part.state === "output-available" && (part.output as { ok?: boolean } | undefined)?.ok !== false) {
				// The practice protocol permits one active problem at a time. A
				// conclusion only settles that active, acknowledged pose; failed or
				// dangling conclusions never reach output-available.
				const active = sections.findLast(s => s.state === "current");
				if (active) active.state = (part.input as { outcome?: unknown } | undefined)?.outcome === "dismissed" ? "skipped" : "covered";
			}
		}
		const covered = sections.filter(s => s.state === "covered").length;
		const settled = covered + sections.filter(s => s.state === "skipped").length;
		const target = Number.isInteger(practiceTarget) && practiceTarget! >= 1 && practiceTarget! <= 100 ? practiceTarget! : undefined;
		const total = target ?? sections.length;
		while (sections.length < total) sections.push({ id: `remaining-${sections.length + 1}`, title: `Problem ${sections.length + 1}`, state: "remaining" });
		return { label: total ? `${covered} / ${total} problems completed${settled > covered ? ` · ${settled - covered} skipped` : ""}` : "Preparing practice…", covered, total, percent: total ? Math.min(100, Math.round(settled / total * 100)) : undefined, sections };
	}
	if (!conclusionAppliesTo(tree, conclusion)) conclusion = undefined;
	if (paperDossier) {
		const coverage = paperCoverage(tree, messages, paperDossier);
		if (coverage.required.length > 0 || !tree?.nodes.length) {
			const items = [...paperDossier.claims, ...paperDossier.components, ...paperDossier.experiments, ...paperDossier.limitations];
			const sections: ProgressSection[] = coverage.required.map(id => {
				const touched = coverage.touched.includes(id);
				const skipped = !touched && conclusion?.skippedNodeIds?.some(skip => skip === id || skip.startsWith(`${id.toLowerCase()}-`));
				const item = items.find(item => item.id === id)!;
				const title = "name" in item ? item.name : "text" in item ? item.text : item.setup;
				const message = messages.find(m => m.role === "assistant" && m.parts.some(p => {
					const snapshot = posedPluginQuestionOfPart(p);
					if (p.pluginQuestion !== undefined ? snapshot?.variant !== "teach" : p.type !== "tool-quiz" && p.type !== "tool-explain") return false;
					const nodeId = ((snapshot?.input ?? p.input) as { nodeId?: unknown } | undefined)?.nodeId;
					return typeof nodeId === "string" && nodeId.startsWith(`${id.toLowerCase()}-`);
				}));
				return { id, title: `${id} — ${title}`, state: touched ? "covered" : skipped ? "skipped" : "remaining", messageId: message?.id };
			});
			const total = coverage.required.length;
			const covered = sections.filter(s => s.state === "covered").length;
			const percent = conclusion ? 100 : total ? Math.round(covered / total * 100) : undefined;
			return { label: `${conclusion ? "Session complete · " : ""}${covered} / ${total} paper items touched${conclusion ? ` · ${sections.filter(s => s.state === "skipped").length} skipped` : ""}${percent === undefined ? "" : ` · ${percent}%`}`, covered, total, percent, sections };
		}
	}
	if (!tree?.nodes.length && conclusion) return { label: "Session complete", covered: 0, total: 0, percent: 100, sections: [] };
	if (!tree?.nodes.length) return { label: "Planning topics…", covered: 0, total: 0, sections: [] };
	const statuses = derivePlanStatuses(tree, messages, conclusion);
	const sections = tree.nodes.map(node => {
		const message = messages.find(m => m.parts.some(p => {
			const snapshot = posedPluginQuestionOfPart(p);
			return (snapshot?.variant === "teach" || p.type === "tool-quiz" || p.type === "tool-explain") && ((snapshot?.input ?? p.input) as { nodeId?: string } | undefined)?.nodeId === node.id;
		}));
		return { id: node.id, title: node.title, state: statuses.skipped?.has(node.id) ? "skipped" as const : statuses.current === node.id ? "current" as const : statuses.visited.has(node.id) ? "covered" as const : "remaining" as const, messageId: message ? anchorOf(message) : undefined };
	});
	const covered = sections.filter(s => s.state === "covered").length;
	if (conclusion) return { label: `Session complete · ${covered} / ${sections.length} topics covered${sections.length > covered ? ` · ${sections.length - covered} skipped` : ""} · 100%`, covered, total: sections.length, percent: 100, sections };
	return { label: `${covered} / ${sections.length} topics covered · ${Math.round(covered / sections.length * 100)}%`, covered, total: sections.length, percent: Math.round(covered / sections.length * 100), sections };
}
