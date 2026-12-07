/** Deterministic evidence reducer. Coverage is not mastery; no model or IO here. */
import type { ChatRecord, CourseState } from "./contracts.ts";
import { failedOutputCallIds, problemInputForConclude, userFacingTextOf } from "./native-messages.ts";
import { normalizeOptions, resolveCorrect } from "./question-core.ts";
import { conclusionAppliesTo } from "./contracts/plan.ts";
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
/** UTF-8 bytes per token used to bound the digest. 3 is conservative for English
 *  JSON (~3.5-4) and keeps CJK/emoji-heavy text under the true token count. */
const BYTES_PER_TOKEN = 3;
export const DEFAULT_DIGEST_TOKENS = 40000;
/** Digest budget for a model: about 45% of its context window, leaving room for
 *  the grounding prompt, the template and the generated handout. */
export function digestBudgetForContext(contextWindow?: number | null): number {
	if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return DEFAULT_DIGEST_TOKENS;
	return Math.min(150000, Math.max(8000, Math.floor(contextWindow * 0.45)));
}

type Obj = Record<string, unknown>;
const isMistake = (item: Obj) => Number(item.severity) > 0 || item.tool === "conclude";
const clip = (value: unknown, limit: number): unknown => {
	if (typeof value !== "string" || value.length <= limit) return value;
	let end = limit;
	const code = value.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end--; // never split a surrogate pair
	return `${value.slice(0, end)} [trimmed]`;
};

/** Never refuses. When the evidence exceeds the budget it degrades in a fixed
 *  order (teacher prose, explanations/thinking, correct answers last-first,
 *  then learner prose) while every wrong and don't-know item keeps its
 *  question, answer and outcome. What was trimmed is listed in `trimmed`. */
export function sessionDigest(records: readonly ChatRecord[], options: { courses?: CourseState; maxTokens?: number } = {}) {
	const maxTokens = options.maxTokens ?? DEFAULT_DIGEST_TOKENS;
	if (!Number.isInteger(maxTokens) || maxTokens < 1) throw new Error("Invalid digest token budget.");
	const sessions = [...records].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map(record => {
		const calls = new Map<string, Record<string, unknown>>();
		for (const message of record.messages) if (message.role === "assistant") for (const part of message.content) if (part.type === "toolCall") calls.set(part.id, part.arguments);
		const courseId = options.courses?.membership[record.id];
		const course = options.courses?.courses.find(c => c.id === courseId);
		// Structural read keeps this unit compatible before U5's optional field lands.
		const conclusion = conclusionAppliesTo(record.tree, record.conclusion) ? record.conclusion : undefined;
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
				if (outcome === "wrong" || outcome === "didn't know") focusAreas.push({ reason: misconception ? "Confident but wrong (confidence >= 70%)" : outcome, messageId: message.id, severity: item.severity });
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
	const notes = new Map<string, number>();
	const note = (what: string, count = 1) => notes.set(what, (notes.get(what) ?? 0) + count);
	const serialize = () => JSON.stringify({ coverageIsNotMastery: true, teacherProseMayBeTruncated: true, trimmed: [...notes].map(([what, count]) => `${what}: ${count}`), sessions: sanitized });
	const bytes = (value: string) => new TextEncoder().encode(value).length;
	const budget = maxTokens * BYTES_PER_TOKEN;
	const fits = () => bytes(serialize()) <= budget;
	const items = sanitized.flatMap(session => session.evidence as Obj[]);
	const lastFirst = <T,>(list: T[]) => [...list].reverse();
	/** Apply `change` to each item last-first until the digest fits; counts only real changes. */
	const shrink = (what: string, list: Obj[], change: (item: Obj) => boolean): boolean => {
		for (const item of lastFirst(list)) {
			if (fits()) return true;
			if (change(item)) note(what);
		}
		return fits();
	};
	const clipFields = (item: Obj, fields: string[], limit: number) => {
		let changed = false;
		for (const field of fields) { const next = clip(item[field], limit); if (next !== item[field]) { item[field] = next; changed = true; } }
		return changed;
	};
	const THINK = ["explanation", "thinking", "readingThinking", "text", "other"];
	const proseOf = (limit: number) => (): boolean => {
		let changed = false;
		for (const session of sanitized) {
			for (const entry of session.learnerProse) { const next = clip(entry.text, limit) as string; if (next !== entry.text) { entry.text = next; changed = true; } }
			for (const thread of session.sideQuestions) for (const m of thread.messages) { const next = clip(m.text, limit) as string; if (next !== m.text) { m.text = next; changed = true; } }
		}
		return changed;
	};
	const trimProse = (what: string, limit: number) => { if (!fits() && proseOf(limit)()) note(what); };
	const others = items.filter(item => !isMistake(item));
	const mistakes = items.filter(isMistake);
	let overBudget = false;
	if (!fits()) {
		shrink("explanations and thinking shortened on correct or ungraded items", others, item => clipFields(item, THINK, 240));
		trimProse("learner and side-question text shortened (600 chars)", 600);
		shrink("options and explanations removed from correct or ungraded items", others, item => { let c = false; for (const f of ["options", "correctOptions", ...THINK]) if (f in item) { delete item[f]; c = true; } return c; });
		shrink("explanations and thinking shortened on wrong or don't-know items (500 chars)", mistakes, item => clipFields(item, THINK, 500));
		// Drop correct items last-first, only as many as needed.
		for (const session of lastFirst(sanitized)) {
			const list = session.evidence as Obj[];
			for (let at = list.length - 1; at >= 0 && !fits(); at--) if (!isMistake(list[at]!)) { list.splice(at, 1); note("correct or ungraded items dropped"); }
		}
		trimProse("learner and side-question text shortened (200 chars)", 200);
		shrink("explanations and thinking shortened on wrong or don't-know items (120 chars)", mistakes, item => clipFields(item, THINK, 120));
		if (!fits()) for (const session of sanitized) if (session.learnerProse.length || session.sideQuestions.length) {
			if (fits()) break;
			note("learner and side-question messages dropped", session.learnerProse.length + session.sideQuestions.length);
			session.learnerProse = []; session.sideQuestions = [];
		}
		shrink("questions and options shortened on wrong or don't-know items", mistakes, item => {
			let c = clipFields(item, ["question", "statement", "modelSolution", "verdict", "correctAnswer"], 400);
			if (Array.isArray(item.options)) { item.options = item.options.map((o: unknown) => ({ ...(o as Obj), label: clip((o as Obj).label, 80) })); c = true; }
			return c;
		});
		if (!fits()) { overBudget = true; note("the wrong and don't-know items alone exceed the budget; sent without further trimming"); }
	}
	// Teacher prose takes whatever room is left, truncating the last entry that fits.
	let truncated = notes.size > 0;
	let room = budget - bytes(serialize());
	outer: for (const [i, prose] of fullProse.entries()) for (const item of prose) {
		const cost = (entry: typeof item) => bytes(JSON.stringify(entry)) + 1;
		if (cost(item) <= room) { sanitized[i]!.teacherProse.push(item); room -= cost(item); continue; }
		truncated = true;
		let low = 0, high = item.text.length;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (cost({ ...item, text: item.text.slice(0, mid) + " [truncated]" }) <= room) low = mid; else high = mid - 1;
		}
		if (low > 0) sanitized[i]!.teacherProse.push({ ...item, text: item.text.slice(0, low) + " [truncated]" });
		break outer;
	}
	const text = serialize();
	return { text, truncated, tokenUpperBound: Math.ceil(bytes(text) / BYTES_PER_TOKEN), maxTokens, overBudget, trimmed: [...notes].map(([what, count]) => `${what}: ${count}`) };
}
