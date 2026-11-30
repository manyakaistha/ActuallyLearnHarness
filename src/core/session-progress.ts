import { derivePlanStatuses, type PlanTree } from "./contracts/plan.ts";
import type { LhViewMessage } from "./view.ts";
import { posedPluginQuestionOfPart } from "./tool-parts.ts";

function anchorOf(message: LhViewMessage): string {
	return message.id;
}

export interface ProgressSection {
	id: string;
	title: string;
	state: "covered" | "current" | "remaining";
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
export function sessionProgress(kind: string | undefined, tree: PlanTree | null | undefined, messages: readonly LhViewMessage[], busy = false): SessionProgress {
	if (kind === "notes") {
		const sections: ProgressSection[] = [];
		for (const message of messages) for (const part of message.parts) {
			if (message.role !== "assistant" || part.type !== "text" || typeof part.text !== "string") continue;
			for (const match of part.text.matchAll(/^#{1,3}\s+(.+)$/gm)) sections.push({ id: `${message.id}-${sections.length}`, title: match[1]!, state: busy ? "current" : "covered", messageId: anchorOf(message) });
		}
		const total = sections.length;
		return { label: total ? `${total} sections · ${busy ? "Generating…" : "Complete"}` : "Preparing notes…", covered: busy ? 0 : total, total, percent: total && !busy ? 100 : undefined, sections };
	}
	if (kind === "practice") {
		const sections: ProgressSection[] = [];
		for (const message of messages) for (const part of message.parts) {
			if ((part.type === "tool-problem" || part.pluginProblem) && (part.state === "output-available" || part.state === "input-available") && typeof part.toolCallId === "string") sections.push({ id: part.toolCallId, title: `Problem ${sections.length + 1}`, state: "current", messageId: anchorOf(message) });
			if (part.type === "tool-conclude" && part.state === "output-available" && (part.output as { ok?: boolean } | undefined)?.ok !== false) {
				const active = sections.findLast(s => s.state === "current");
				if (active) active.state = "covered";
			}
		}
		const covered = sections.filter(s => s.state === "covered").length;
		return { label: sections.length ? `${covered} / ${sections.length} problems completed` : "Preparing practice…", covered, total: sections.length, percent: sections.length ? Math.round(covered / sections.length * 100) : undefined, sections };
	}
	if (!tree?.nodes.length) return { label: "Planning topics…", covered: 0, total: 0, sections: [] };
	const statuses = derivePlanStatuses(tree, messages);
	const sections = tree.nodes.map(node => {
		const message = messages.find(m => m.parts.some(p => {
			const snapshot = posedPluginQuestionOfPart(p);
			return (snapshot?.variant === "teach" || p.type === "tool-quiz" || p.type === "tool-explain") && ((snapshot?.input ?? p.input) as { nodeId?: string } | undefined)?.nodeId === node.id;
		}));
		return { id: node.id, title: node.title, state: statuses.current === node.id ? "current" as const : statuses.visited.has(node.id) ? "covered" as const : "remaining" as const, messageId: message ? anchorOf(message) : undefined };
	});
	const covered = sections.filter(s => s.state === "covered").length;
	return { label: `${covered} / ${sections.length} topics covered · ${Math.round(covered / sections.length * 100)}%`, covered, total: sections.length, percent: Math.round(covered / sections.length * 100), sections };
}
