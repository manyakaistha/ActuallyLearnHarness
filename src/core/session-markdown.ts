/**
 * Session → markdown — the ONE formatting engine (owner ruling 2026-09-27).
 *
 * The extractor's view of a teaching session and the future user-facing
 * session export share this engine: a session is rendered as clean,
 * readable markdown — speaker headers, quiz/check-in blocks, tool notes —
 * with optional message-id anchors. Since the submit-schema slim
 * (2026-09-28) propositions no longer report message ids — the extractor
 * renders anchorless and provenance is chat-level — so the anchors today
 * serve only the future user-facing export; `anchors: false` mints the
 * same document without them.
 *
 * Pure core: native messages in (LhMessage), string out. Content parity
 * with the coverage line builder (core/coverage.ts messageViewLines) is
 * deliberate — every message that produces view lines produces a markdown
 * block, in the same order — but the formats are SEPARATE by design
 * (2026-09-27): coverage fingerprints hash the line format and stay stable
 * (no mass re-extraction when presentation changes); markdown is
 * presentation. A failed tool call renders nothing (retry context, not
 * learning evidence); custom markers are invisible, same as the view.
 */

import { citationsToReadableText } from "./citations.ts";
import type { ShowImageDetails } from "./contracts/chat.ts";
import { isSubagentFailure, type EmbeddedVisualDetails, type SteerDetails, type VisualResult } from "./contracts/jobs.ts";
import type { LhMessage } from "./native-messages.ts";
import {
	failedOutputCallIds,
	PRACTICE_CONCLUDE_TOOL,
	PRACTICE_PROBLEM_TOOL,
	problemInputForConclude,
	SEND_TO_USER_TOOL,
	userFacingTextOf,
	pluginQuestionResultMatches,
} from "./native-messages.ts";
import { readPluginQuestionMessageAnnotation, readPluginQuestionAnswer, readPluginQuestionCancellation } from "./plugin-questions.ts";
import { readPluginProblemSnapshot, readPluginProblemSubmission, pluginProblemById } from "./plugin-problems.ts";
import type { ToolResultMessage } from "@earendil-works/pi-ai";

/** The practice join context (owner-approved, 2026-10-06 export round):
 *  practice tool RESULTS are acks — the statement, outcome, and verdict
 *  all live in the assistant's call arguments, and the model solution
 *  commits at POSE time. The markdown blocks join them the same way the
 *  view seam folds cards (clean-only: a refused pose's result is errored
 *  and renders nothing before this join is ever reached). */
export interface MarkdownContext {
	messages: ReadonlyArray<LhMessage>;
	/** toolCallId → the call part's name + arguments. */
	calls: Map<string, { name: string; args: Record<string, unknown> | undefined }>;
	failedOutputCalls?: ReadonlySet<string>;
}

function markdownContext(messages: ReadonlyArray<LhMessage>): MarkdownContext {
	const calls: MarkdownContext["calls"] = new Map();
	for (const message of messages) {
		if ((message as { role?: string }).role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			const block = part as { type?: string; id?: string; name?: string; arguments?: unknown };
			if (block.type === "toolCall" && typeof block.id === "string") {
				calls.set(block.id, {
					name: typeof block.name === "string" ? block.name : "",
					args: (block.arguments ?? undefined) as Record<string, unknown> | undefined,
				});
			}
		}
	}
	return { messages, calls, failedOutputCalls: failedOutputCallIds(messages) };
}

/** solvedWithHints → "Solved with hints" — the outcome enum reads as prose. */
function outcomeLabel(outcome: string): string {
	const spaced = outcome.replace(/([a-z])([A-Z])/g, (_, lo: string, hi: string) => `${lo} ${hi.toLowerCase()}`);
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function pathBasename(filePath: string): string {
	const trimmed = filePath.trim();
	if (!trimmed) return "";
	const parts = trimmed.split(/[\\/]/).filter(Boolean);
	return parts.at(-1) ?? trimmed;
}

/** Render a delivered Illustrator figure or Python animation as Markdown, or null when failed. */
export function visualArtifactMarkdown(visual: VisualResult, caption?: string): string | null {
	if (!visual || isSubagentFailure("visual", visual)) return null;
	const label = caption?.trim() || visual.title?.trim();
	const parts: string[] = [];
	if (visual.media?.file) {
		const engineLabel = visual.media.engine === "manim" ? "Manim" : "Matplotlib";
		parts.push(label ? `#### Animated Illustration: ${label}` : "#### Animated Illustration");
		if (visual.notes?.trim()) parts.push(`> ${visual.notes.trim().replace(/\n/g, "\n> ")}`);
		parts.push(`![${label || "Animated illustration"}](/api/visual-media/${visual.media.file})`);
		parts.push(`*Rendered with ${engineLabel}.*`);
		const sourceCode = (visual.sourceCode ?? visual.media.sourceCode)?.trim();
		if (sourceCode) {
			parts.push(`<details><summary>Python source</summary>\n\n\`\`\`python\n${sourceCode}\n\`\`\`\n\n</details>`);
		}
		return parts.join("\n\n");
	}
	parts.push(label ? `#### Figure: ${label}` : "#### Figure");
	if (visual.notes?.trim()) parts.push(`> ${visual.notes.trim().replace(/\n/g, "\n> ")}`);
	if (visual.image?.path) {
		const pageNote = visual.image.page !== undefined ? ` (p. ${visual.image.page})` : "";
		parts.push(`**Source image:** \`${visual.image.path}\`${pageNote}`);
	}
	if (visual.svg?.trim()) {
		parts.push(`\`\`\`svg\n${visual.svg.trim()}\n\`\`\``);
	}
	return parts.join("\n\n");
}

function embeddedVisualMarkdown(details: unknown): string | null {
	const d = details as Partial<EmbeddedVisualDetails> | undefined;
	if (!d) return null;
	if (d.kind === "visual" && d.visual) return visualArtifactMarkdown(d.visual, d.caption);
	if (d.kind === "image" && d.image?.path) {
		const label = d.caption?.trim() || d.image.caption?.trim() || pathBasename(d.image.path) || "Figure";
		return `![${label}](${d.image.path})`;
	}
	return null;
}

function showImageMarkdown(details: unknown): string | null {
	const d = details as Partial<ShowImageDetails> | undefined;
	if (!d?.path) return null;
	const label = d.caption?.trim() || pathBasename(d.path) || d.path;
	return `**Figure:** ${label} (\`${d.path}\`)`;
}

function steerVisualMarkdown(message: LhMessage): string | null {
	if (message.role !== "custom" || message.customType !== "subagent-steer") return null;
	const d = message.details as Partial<SteerDetails> | undefined;
	if (d?.kind !== "visual" || !d.result) return null;
	return visualArtifactMarkdown(d.result as VisualResult);
}

/** One tool result's learner-visible outcome, rendered as body lines. */
function toolResultBody(result: ToolResultMessage, ctx?: MarkdownContext): { heading: string; body: string[] } {
	const pluginAnswer = readPluginQuestionAnswer(result.details);
	const cancellation = readPluginQuestionCancellation(result.details);
	if (pluginAnswer || cancellation) {
		const bound = ctx?.messages.some(message => message.role === "assistant" && Array.isArray(message.content) && message.content.some((block, contentIndex) => {
			if (block.type !== "toolCall") return false;
			const annotation = readPluginQuestionMessageAnnotation(message, contentIndex);
			return annotation.status !== "absent" && pluginQuestionResultMatches(result as LhMessage, { messageId: message.id, contentIndex, toolCallId: block.id, toolName: block.name }, annotation);
		}));
		if (!bound) return { heading: "Question", body: ["Question unavailable"] };
		if (cancellation) return { heading: "Question", body: ["The question was cancelled without a learner answer."] };
		const body = [`**Answer:** ${typeof pluginAnswer!.answer === "string" ? pluginAnswer!.answer : JSON.stringify(pluginAnswer!.answer)}`];
		if (pluginAnswer!.thinking !== undefined) body.push(`**Thinking:** ${pluginAnswer!.thinking}`);
		if (pluginAnswer!.readingThinking !== undefined) body.push(`**Reading thinking:** ${pluginAnswer!.readingThinking}`);
		return { heading: "Learner answer", body };
	}
	const out = result.details as
		| Partial<{
				questionText: string;
				correct: boolean;
				dontKnow: boolean;
				note: string;
				text: string;
				answers: Array<string | { label?: unknown }>;
				other: string;
				dismissed: boolean;
		  }>
		| undefined;

	if (
		result.toolName === "quiz" ||
		result.toolName === "probe" ||
		result.toolName === "explain" ||
		result.toolName === "recall"
	) {
		const heading =
			result.toolName === "quiz"
				? "Quiz"
				: result.toolName === "probe"
					? "Probe"
					: result.toolName === "recall"
						? "Recall"
						: "Recall check"; // explain — the teach free-recall name
		const question = typeof out?.questionText === "string" && out.questionText ? out.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		if (out?.dismissed === true) body.push("The learner skipped this check.");
		else if (out?.dontKnow === true) body.push("The learner did not know.");
		else if (out?.correct === true) body.push("The learner answered correctly.");
		else if (out?.correct === false) body.push("The learner answered incorrectly.");
		else if (typeof out?.text === "string" && out.text.trim()) body.push(`The learner answered in his own words: ${out.text.trim()}`);
		if (typeof out?.note === "string" && out.note) body.push(`*(his thinking: ${out.note})*`);
		return { heading, body };
	}

	const pluginProblem = readPluginProblemSnapshot((result.details as { pluginProblem?: unknown } | undefined)?.pluginProblem);
	if (pluginProblem && ctx && pluginProblemById(ctx.messages, pluginProblem.problemId)) {
		return { heading: "Problem", body: [pluginProblem.input.statement] };
	}
	if (ctx !== undefined && result.toolName === PRACTICE_PROBLEM_TOOL) {
		const statement = ctx.calls.get(result.toolCallId)?.args?.statement;
		return {
			heading: "Problem",
			body: [typeof statement === "string" && statement.trim() ? statement.trim() : "(no statement)"],
		};
	}

	if (ctx !== undefined && result.toolName === PRACTICE_CONCLUDE_TOOL) {
		const args = ctx.calls.get(result.toolCallId)?.args;
		const outcome = typeof args?.outcome === "string" && args.outcome.trim() ? args.outcome.trim() : "";
		const verdict = typeof args?.verdict === "string" && args.verdict.trim() ? args.verdict.trim() : undefined;
		if (outcome === "dismissed") return { heading: "Concluded", body: ["The learner skipped this problem."] };
		const label = outcome !== "" ? `**${outcomeLabel(outcome)}.**` : "**Concluded.**";
		const body = [verdict !== undefined ? `${label} ${verdict}` : label];
		// The reveal (owner round, 2026-10-05): the solution committed at
		// pose time — the newest cleanly-posed problem before this conclude.
		const input = problemInputForConclude(ctx.messages, result.toolCallId);
		const solution = typeof input?.modelSolution === "string" && input.modelSolution.trim() ? input.modelSolution.trim() : undefined;
		if (solution !== undefined) body.push(`> **Model solution**\n>\n> ${solution.replace(/\n/g, "\n> ")}`);
		return { heading: "Concluded", body };
	}

	if (result.toolName === "ask_user_question") {
		const question = typeof out?.questionText === "string" && out.questionText ? out.questionText : "(no question text)";
		const body = [`**Q:** ${question}`];
		const chosen = [
			// Stored answers are option records ({ label, value, index }); older ones are strings.
			...(Array.isArray(out?.answers)
				? out.answers.map((a) => typeof a === "string" ? a : typeof a?.label === "string" ? a.label : "").filter(Boolean)
				: []),
			...(typeof out?.other === "string" && out.other.trim() ? [out.other.trim()] : []),
		];
		if (typeof out?.text === "string" && out.text.trim()) body.push(`The learner answered: ${out.text.trim()}`);
		else if (chosen.length > 0) body.push(`The learner chose: ${chosen.join(", ")}`);
		else if (out?.dismissed === true) body.push("The learner skipped this question.");
		if (typeof out?.note === "string" && out.note) body.push(`*(his thinking: ${out.note})*`);
		return { heading: "Question", body };
	}

	// Parity with the line builder: other clean tool results are one line.
	return { heading: "Tool", body: [`*${result.toolName} result delivered*`] };
}

/**
 * ONE message as a markdown block — `null` when the message renders
 * nothing (a failed tool call, a bare marker, an empty text part set).
 * `mid` is the provenance anchor shown when `anchors` is on.
 */
export function messageMarkdown(
	message: LhMessage,
	mid: string,
	anchors = true,
	ctx?: MarkdownContext,
): string | null {
	const role = (message as { role?: string }).role;
	const anchor = anchors ? ` · ${mid}` : "";
	const parts: string[] = [];

	if (message.role === "custom" && message.customType === "plugin-problem-submission") {
		const submitted = readPluginProblemSubmission(message.details);
		if (submitted) parts.push(`### Learner${anchor}\n\n\`\`\`json\n${JSON.stringify({ submission: submitted.submission, thinking: submitted.thinking, ...(submitted.processing ? { processing: submitted.processing } : {}) }, null, 2)}\n\`\`\``);
	} else if (role === "user") {
		for (const text of userFacingTextOf((message as { content: unknown }).content)) {
			parts.push(`### Learner${anchor}\n\n${citationsToReadableText(text).trim()}`);
		}
	} else if (role === "assistant") {
		for (const text of userFacingTextOf((message as { content: unknown }).content, ctx?.failedOutputCalls ?? failedOutputCallIds([message]))) {
			parts.push(`### Teacher${anchor}\n\n${text.trim()}`);
		}
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const [contentIndex, block] of message.content.entries()) {
				if (block.type !== "toolCall") continue;
				const annotation = readPluginQuestionMessageAnnotation(message, contentIndex);
				if (annotation.status === "posed") parts.push(`### Question${anchor}\n\n${annotation.snapshot.input.question}`);
			}
		}
	} else if (role === "toolResult") {
		const result = message as ToolResultMessage;
		if (result.isError || result.toolName === SEND_TO_USER_TOOL) return null; // retry context or output ack, not learning evidence
		const { heading, body } = toolResultBody(result, ctx);
		parts.push(`### ${heading}${anchor}\n\n${citationsToReadableText(body.join("\n\n"))}`);
	}

	// custom markers are invisible, same as the extraction view.
	return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * A whole session (or one extraction BATCH — same engine, subset of
 * messages) as one markdown document. Blocks render in message order;
 * messages that render nothing are skipped silently. The optional title
 * mints the document header (`# <title>`).
 */
export function sessionMarkdown(
	messages: ReadonlyArray<LhMessage>,
	opts: { title?: string; anchors?: boolean; notes?: boolean; includeVisuals?: boolean } = {},
): string {
	const blocks: string[] = [];
	if (opts.title !== undefined && opts.title.length > 0) blocks.push(`# ${opts.title}`);
	const ctx = markdownContext(messages);
	for (const message of messages) {
		if (opts.notes) {
			if (message.role === "assistant") {
				for (const text of userFacingTextOf(message.content, ctx.failedOutputCalls)) blocks.push(text.trim());
			} else if (message.role === "custom") {
				const block = steerVisualMarkdown(message);
				if (block !== null) blocks.push(block);
			} else if (message.role === "toolResult" && !message.isError) {
				if (message.toolName === "embed_session_visual") {
					const block = embeddedVisualMarkdown(message.details);
					if (block !== null) blocks.push(block);
				} else if (message.toolName === "show_image") {
					const block = showImageMarkdown(message.details);
					if (block !== null) blocks.push(block);
				}
			}
			continue;
		}
		if (opts.includeVisuals) {
			if (message.role === "custom") {
				const block = steerVisualMarkdown(message);
				if (block !== null) blocks.push(block);
				continue;
			}
			if (message.role === "toolResult") {
				if (message.isError || message.toolName === SEND_TO_USER_TOOL || message.toolName === "visual") continue;
				if (message.toolName === "embed_session_visual") {
					const block = embeddedVisualMarkdown(message.details);
					if (block !== null) blocks.push(block);
					continue;
				}
				if (message.toolName === "show_image") {
					const block = showImageMarkdown(message.details);
					if (block !== null) blocks.push(block);
					continue;
				}
			}
		}
		const block = messageMarkdown(message, (message as { id?: string }).id ?? "", opts.anchors ?? true, ctx);
		if (block !== null) blocks.push(block);
	}
	return blocks.join("\n\n");
}
