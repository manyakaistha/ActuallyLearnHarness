import * as fs from "node:fs";
import * as path from "node:path";
import type { HandoutTemplate } from "../core/contracts/chat.ts";
const fragments: Record<HandoutTemplate, string> = { revision: "11-handout-revision.md", mistakes: "12-handout-mistakes.md", session: "13-handout-session.md", cheatsheet: "14-handout-cheatsheet.md" };
/** The digest is JSON, so escaping `<` as \u003c is lossless and means no quoted
 *  session text can ever spell the closing tag (or any other tag). */
export const escapeEvidence = (digest: string) => digest.replace(/</g, "\\u003c");
export function handoutPrompt(template: HandoutTemplate, digest: string, density?: string): string {
	const directory = path.join(process.cwd(), "src/agent/prompts/notes");
	return [`Generate ${HANDOUT_TEMPLATES[template]}.`, fs.readFileSync(path.join(directory, "10-handout-grounding.md"), "utf8"),
		fs.readFileSync(path.join(directory, fragments[template]), "utf8"), `Density: ${density ?? "Structured Summary"}.`,
		"<session-evidence>", escapeEvidence(digest), "</session-evidence>"].join("\n\n");
}

import { stores } from "./stores.ts";
import { handleChatInput } from "./chat-handler.ts";
import { handoutRequest, HANDOUT_TEMPLATES, selectHandoutSessions } from "../core/handouts.ts";
import { digestBudgetForContext, sessionDigest } from "../core/session-digest.ts";
import { sessionProgress } from "../core/session-progress.ts";
import { projectView } from "../core/view.ts";
import { applyCourseAction } from "../core/courses.ts";
import { beginDataActivity, dataMigrationInProgress } from "../store/data-write-gate.ts";
import { catalogContextLimits } from "./model-catalog.ts";
import { removeSourcesFromCourses } from "./courses.ts";

export async function listHandouts() {
	const courses = stores.courseStore.read();
	return Response.json({ sessions: stores.chatStore.listChats().flatMap(summary => {
		const record = stores.chatStore.getChat(summary.id);
		if (!record) return [];
		return [{ ...summary, courseId: courses.membership[summary.id] ?? null,
			coverage: sessionProgress(record.kind, record.tree, projectView(record.messages), false, record.practiceTarget).label }];
	}) });
}

/** The strong model's context window sizes the digest; unknown models use the default. */
function digestBudget(): number {
	try {
		const model = stores.settingsStore.readSettings()?.models?.strong?.model;
		return digestBudgetForContext(model ? catalogContextLimits().get(`${model.provider}:${model.id}`) : undefined);
	} catch { return digestBudgetForContext(); }
}

/** Undo createChat for a handout that never started generating. */
function discardHandoutChat(chatId: string) {
	stores.chatStore.deleteChat(chatId);
	removeSourcesFromCourses(new Set([chatId]));
}

/**
 * Admission only: validates, creates the notes chat, starts the turn through the
 * normal chat-turn machinery and returns the chat id. The caller navigates to the
 * chat, which streams the generation and shows any later failure with its usual
 * retry. A failure before the turn starts leaves nothing behind.
 */
export async function generateHandout(request: Request, runTurn: typeof handleChatInput = handleChatInput) {
	const parsed = handoutRequest.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return Response.json({ error: "Choose a valid session/course scope, template and density." }, { status: 400 });
	if (dataMigrationInProgress()) return Response.json({ error: "A data folder change is in progress." }, { status: 409 });
	const end = beginDataActivity();
	try {
		const input = parsed.data;
		const courses = stores.courseStore.read();
		const records = stores.chatStore.listChats().flatMap(s => { const record = stores.chatStore.getChat(s.id); return record ? [record] : []; });
		let selected;
		let prompt;
		try {
			selected = selectHandoutSessions(input, records, courses);
		} catch (error) {
			return Response.json({ error: error instanceof Error ? error.message : "Invalid scope." }, { status: 400 });
		}
		let digest;
		try {
			digest = sessionDigest(selected, { courses, maxTokens: digestBudget() });
			prompt = handoutPrompt(input.template, digest.text, input.density);
		} catch (error) {
			return Response.json({ error: error instanceof Error ? error.message : "Could not prepare the handout evidence." }, { status: 500 });
		}
		const source = { kind: "sessions" as const, chatIds: selected.map(c => c.id), ...(input.courseId ? { courseId: input.courseId } : {}), template: input.template };
		const title = `${HANDOUT_TEMPLATES[input.template]} · ${input.courseId ? courses.courses.find(c => c.id === input.courseId)!.name : selected.length === 1 ? selected[0]!.title : `${selected.length} sessions`}`;
		const chat = stores.chatStore.createChat(title, "notes", undefined, source);
		let turn: Response;
		try {
			if (input.courseId) stores.courseStore.write(applyCourseAction(courses, { action: "assign", sourceId: chat.id, courseId: input.courseId }, { id: "", at: new Date().toISOString() }));
			const strong = stores.settingsStore.readSettings()?.models?.strong;
			if (strong?.model) stores.chatStore.saveSettings(chat.id, { model: strong.model, thinkingLevel: strong.thinkingLevel });
			turn = await runTurn(chat.id, { type: "text", text: prompt });
		} catch (error) {
			discardHandoutChat(chat.id);
			return Response.json({ error: error instanceof Error ? error.message : "Could not start handout generation." }, { status: 500 });
		}
		if (!turn.ok) {
			const body = await turn.json().catch(() => ({ error: "Could not generate handout." }));
			discardHandoutChat(chat.id);
			return Response.json(body, { status: turn.status });
		}
		return Response.json({ id: chat.id, title, notesSource: source, trimmed: digest.trimmed, overBudget: digest.overBudget }, { status: 201 });
	} finally { end(); }
}

export async function getHandoutDigest(request: Request) {
	const params = new URL(request.url).searchParams;
	const parsed = handoutRequest.safeParse({ chatIds: params.has("chatIds") ? params.get("chatIds")!.split(",") : undefined, courseId: params.get("courseId") ?? undefined, template: "session" });
	if (!parsed.success) return Response.json({ error: "Choose sessions or a course." }, { status: 400 });
	try {
		const courses = stores.courseStore.read();
		const records = stores.chatStore.listChats().flatMap(s => { const r = stores.chatStore.getChat(s.id); return r ? [r] : []; });
		return Response.json(sessionDigest(selectHandoutSessions(parsed.data, records, courses), { courses, maxTokens: digestBudget() }));
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : "Invalid scope." }, { status: 400 });
	}
}
