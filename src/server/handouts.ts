import * as fs from "node:fs";
import * as path from "node:path";
import type { HandoutTemplate } from "../core/contracts/chat.ts";
const fragments: Record<HandoutTemplate, string> = { revision: "11-handout-revision.md", mistakes: "12-handout-mistakes.md", session: "13-handout-session.md", cheatsheet: "14-handout-cheatsheet.md" };
export function handoutPrompt(template: HandoutTemplate, digest: string, density?: string): string {
	const directory = path.join(process.cwd(), "src/agent/prompts/notes");
	return [`Generate ${HANDOUT_TEMPLATES[template]}.`, fs.readFileSync(path.join(directory, "10-handout-grounding.md"), "utf8"),
		fs.readFileSync(path.join(directory, fragments[template]), "utf8"), `Density: ${density ?? "Structured Summary"}.`,
		"<session-evidence>", digest, "</session-evidence>"].join("\n\n");
}

import { stores } from "./stores.ts";
import { handleChatInput } from "./chat-handler.ts";
import { runningTurn, turnFailure } from "./turn-runs.ts";
import { handoutRequest, HANDOUT_TEMPLATES, selectHandoutSessions } from "../core/handouts.ts";
import { DigestBudgetError, sessionDigest } from "../core/session-digest.ts";
import { sessionProgress } from "../core/session-progress.ts";
import { projectView } from "../core/view.ts";
import { applyCourseAction } from "../core/courses.ts";
import { beginDataActivity, dataMigrationInProgress } from "../store/data-write-gate.ts";

export async function listHandouts() {
	const courses = stores.courseStore.read();
	return Response.json({ sessions: stores.chatStore.listChats().flatMap(summary => {
		const record = stores.chatStore.getChat(summary.id);
		if (!record) return [];
		return [{ ...summary, courseId: courses.membership[summary.id] ?? null,
			coverage: sessionProgress(record.kind, record.tree, projectView(record.messages), false, record.practiceTarget).label }];
	}) });
}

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
		let digest;
		try {
			selected = selectHandoutSessions(input, records, courses);
			digest = sessionDigest(selected, { courses });
		} catch (error) {
			return Response.json({ error: error instanceof Error ? error.message : "Invalid scope." }, { status: error instanceof DigestBudgetError ? 413 : 400 });
		}
		const source = { kind: "sessions" as const, chatIds: selected.map(c => c.id), ...(input.courseId ? { courseId: input.courseId } : {}), template: input.template };
		const title = `${HANDOUT_TEMPLATES[input.template]} · ${input.courseId ? courses.courses.find(c => c.id === input.courseId)!.name : selected.length === 1 ? selected[0]!.title : `${selected.length} sessions`}`;
		const chat = stores.chatStore.createChat(title, "notes", undefined, source);
		if (input.courseId) stores.courseStore.write(applyCourseAction(courses, { action: "assign", sourceId: chat.id, courseId: input.courseId }, { id: "", at: new Date().toISOString() }));
		const strong = stores.settingsStore.readSettings()?.models?.strong;
		if (strong?.model) stores.chatStore.saveSettings(chat.id, { model: strong.model, thinkingLevel: strong.thinkingLevel });
		const turn = await runTurn(chat.id, { type: "text", text: handoutPrompt(input.template, digest.text, input.density) });
		if (!turn.ok) return Response.json({ ...(await turn.json().catch(() => ({ error: "Could not generate handout." }))), id: chat.id }, { status: turn.status });
		// The turn POST acknowledges admission; attach to its registered stream
		// to wait for canonical persistence, exactly as the chat view does.
		const running = runningTurn(chat.id);
		if (running) await new Response(running.subscribe()).arrayBuffer();
		const failure = turnFailure(chat.id);
		if (failure) return Response.json({ error: failure, id: chat.id }, { status: 502 });
		const final = stores.chatStore.getChat(chat.id);
		const lastAssistant = final?.messages.findLast(m => m.role === "assistant");
		if (lastAssistant?.role === "assistant" && ["error", "aborted"].includes(lastAssistant.stopReason)) return Response.json({ error: lastAssistant.errorMessage ?? "Handout generation stopped. Open the notes session to retry.", id: chat.id }, { status: 502 });
		return Response.json({ id: chat.id, title, notesSource: source }, { status: 201 });
	} finally { end(); }
}

export async function getHandoutDigest(request: Request) {
	const params = new URL(request.url).searchParams;
	const parsed = handoutRequest.safeParse({ chatIds: params.has("chatIds") ? params.get("chatIds")!.split(",") : undefined, courseId: params.get("courseId") ?? undefined, template: "session" });
	if (!parsed.success) return Response.json({ error: "Choose sessions or a course." }, { status: 400 });
	try {
		const courses = stores.courseStore.read();
		const records = stores.chatStore.listChats().flatMap(s => { const r = stores.chatStore.getChat(s.id); return r ? [r] : []; });
		return Response.json(sessionDigest(selectHandoutSessions(parsed.data, records, courses), { courses }));
	} catch (error) {
		return Response.json({ error: error instanceof Error ? error.message : "Invalid scope." }, { status: error instanceof DigestBudgetError ? 413 : 400 });
	}
}
