/** Deterministic evidence reducer. Coverage is not mastery; no model or IO here. */
import type { ChatRecord, CourseState } from "./contracts.ts";
import { failedOutputCallIds, problemInputForConclude, userFacingTextOf } from "./native-messages.ts";
import { normalizeOptions, resolveCorrect } from "./question-core.ts";
import { sessionProgress } from "./session-progress.ts";
import { projectView } from "./view.ts";

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
/** Never serialize image channels, snapshots, or tool payloads wholesale. */
function clean(value: unknown): unknown {
	if (typeof value === "string") return value.replace(/data:[\w.+/-]+(?:;[\w=.+-]+)*;base64,[A-Za-z0-9+/=]+/g, "[image omitted]");
	if (Array.isArray(value)) return value.map(clean);
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => !["images", "imageSnapshots", "data"].includes(key)).map(([key, v]) => [key, clean(v)]));
	return value;
}
export class DigestBudgetError extends Error {
	constructor() { super("The learning evidence exceeds the handout budget. Choose fewer sessions so no answers or mistakes are lost."); }
}

export function sessionDigest(records: readonly ChatRecord[], options: { courses?: CourseState; maxTokens?: number } = {}) {
	const maxTokens = options.maxTokens ?? 24000;
	if (!Number.isInteger(maxTokens) || maxTokens < 1) throw new Error("Invalid digest token budget.");
	const sessions = [...records].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map(record => {
		const calls = new Map<string, Record<string, unknown>>();
		for (const message of record.messages) if (message.role === "assistant") for (const part of message.content) if (part.type === "toolCall") calls.set(part.id, part.arguments);
		const courseId = options.courses?.membership[record.id];
		const course = options.courses?.courses.find(c => c.id === courseId);
		// Structural read keeps this unit compatible before U5's optional field lands.
		const conclusion = (record as ChatRecord & { conclusion?: { at: string; by: string; summary?: string; skippedNodeIds?: string[] } }).conclusion;
		const progress = sessionProgress(record.kind, record.tree, projectView(record.messages), false, record.practiceTarget);
		if (conclusion && record.kind !== "practice" && record.kind !== "notes") {
			for (const section of progress.sections) section.state = conclusion.skippedNodeIds?.includes(section.id) ? "skipped" : "covered";
			progress.covered = progress.sections.filter(s => s.state === "covered").length;
			progress.label = `${progress.covered} / ${progress.total} topics covered · Session complete`;
			progress.percent = progress.total ? Math.round(progress.covered / progress.total * 100) : undefined;
		}
		const evidence: Record<string, unknown>[] = [];
		const focusAreas: Record<string, unknown>[] = [];
		for (const message of record.messages) {
			if (message.role !== "toolResult" || message.isError) continue;
			const args = calls.get(message.toolCallId) ?? {};
			const d = object(message.details);
			if (d.ok === false) continue;
			if (["quiz", "probe", "recall", "explain", "ask_user_question"].includes(message.toolName)) {
				const authoredOptions = normalizeOptions(args.options as Parameters<typeof normalizeOptions>[0]);
				const options = Array.isArray(d.options) ? d.options : authoredOptions.map((o, i) => ({ index: i + 1, label: o.label }));
				const resolved = resolveCorrect(args.correctAnswer as string | string[] | undefined, authoredOptions);
				const correctIndices = Array.isArray(d.correctIndices) ? d.correctIndices : resolved.indices;
				const outcome = d.dismissed ? "dismissed" : d.dontKnow ? "didn't know" : d.correct === true ? "correct" : d.correct === false ? "wrong" : "ungraded";
				const confidence = typeof d.confidence === "number" ? d.confidence : undefined;
				const misconception = outcome === "wrong" && confidence !== undefined && confidence >= 70;
				const item = { messageId: message.id, tool: message.toolName, question: d.questionText ?? args.question,
					options, chosen: d.answers ?? [], text: d.text, other: d.other,
					correctOptions: options.filter(o => correctIndices.includes(object(o).index)),
					correctAnswer: d.committed ?? args.correctAnswer, outcome, confidence,
					explanation: d.explanation ?? args.explanation, thinking: d.thinking ?? d.note, readingThinking: d.readingThinking,
					misconception, severity: outcome === "wrong" ? 1 + (confidence ?? 0) / 100 : outcome === "didn't know" ? 1 : 0 };
				evidence.push(item);
				if (outcome === "wrong" || outcome === "didn't know") focusAreas.push({ reason: misconception ? "Confident but wrong (confidence >= 70%)" : outcome, messageId: message.id, question: item.question, severity: item.severity });
			} else if (message.toolName === "conclude") {
				const problem = problemInputForConclude(record.messages, message.toolCallId);
				evidence.push({ messageId: message.id, tool: "conclude", statement: problem?.statement, modelSolution: problem?.modelSolution, outcome: args.outcome, verdict: args.verdict });
				if (["solvedWithHints", "surrendered", "movedOn"].includes(String(args.outcome))) focusAreas.push({ reason: args.outcome, statement: problem?.statement, verdict: args.verdict, severity: args.outcome === "solvedWithHints" ? 0.8 : 1 });
			} else if (message.toolName === "probe_done") evidence.push({ messageId: message.id, tool: "probe_done", assessment: args.assessment });
		}
		for (const nodeId of conclusion?.skippedNodeIds ?? []) focusAreas.push({ reason: "Skipped topic (not covered)", nodeId, title: record.tree?.nodes.find(n => n.id === nodeId)?.title, severity: 0.5 });
		const failedCalls = failedOutputCallIds(record.messages);
		const teacherProse = record.messages.flatMap(message => message.role === "assistant" ? userFacingTextOf(message.content, failedCalls).map(text => ({ messageId: message.id, text })) : []);
		const learnerProse = record.messages.flatMap(message => message.role === "user" ? userFacingTextOf(message.content).map(text => ({ messageId: message.id, text }))
			: message.role === "custom" && message.customType === "practice-thinking" ? [{ messageId: message.id, text: String(object(message.details).text ?? "") }] : []);
		return { id: record.id, title: record.title, date: record.createdAt, kind: record.kind ?? "teach", course: course ? { id: course.id, name: course.name } : undefined,
			plan: { nodes: progress.sections, edges: record.tree?.edges ?? [], coverage: progress.label }, conclusion,
			evidence, focusAreas: focusAreas.sort((a, b) => Number(b.severity) - Number(a.severity)),
			sideQuestions: record.sideChats?.map(thread => ({ anchor: thread.anchor.blockText, messages: thread.messages.map(m => ({ role: m.role, text: m.text })) })) ?? [],
			learnerProse, teacherProse };
	});
	const sanitized = clean(sessions) as typeof sessions;
	const fullProse = sanitized.map(s => s.teacherProse);
	for (const session of sanitized) session.teacherProse = [];
	const serialize = () => JSON.stringify({ coverageIsNotMastery: true, teacherProseMayBeTruncated: true, sessions: sanitized });
	// Byte length is a conservative token upper bound, even for Unicode text.
	const bytes = (value: string) => new TextEncoder().encode(value).length;
	if (bytes(serialize()) > maxTokens) throw new DigestBudgetError();
	let truncated = false;
	for (const [i, prose] of fullProse.entries()) for (const item of prose) {
		const session = sanitized[i]!;
		session.teacherProse.push(item);
		if (bytes(serialize()) <= maxTokens) continue;
		let low = 0, high = item.text.length;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			session.teacherProse[session.teacherProse.length - 1] = { ...item, text: item.text.slice(0, mid) + " [truncated]" };
			if (bytes(serialize()) <= maxTokens) low = mid; else high = mid - 1;
		}
		session.teacherProse.pop();
		if (low > 0) session.teacherProse.push({ ...item, text: item.text.slice(0, low) + " [truncated]" });
		truncated = true;
	}
	const text = serialize();
	return { text, truncated, tokenUpperBound: bytes(text), maxTokens };
}
