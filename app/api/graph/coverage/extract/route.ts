/**
 * POST /api/graph/coverage/extract — the manual extraction affordance
 * (vision-extraction-coverage.md): run the pipeline over ONE session's
 * uncovered content, whatever its size — the user's answer to an aborted
 * run, a pipeline error, or a session that went dormant under the chunk
 * budget. The pipeline itself batches under the graph.extractionChunkTokens setting (extraction-UX redesign,
 * 2026-09-24) and
 * checkpoints coverage per merged batch, so this is the same run the
 * scheduler fires, just user-initiated. A restart cancels and awaits the
 * previous run before resuming checkpoints. 409 protects active teaching turns.
 */
import { extraction, isTurnRunning, getChat } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const chatId = body && typeof body === "object" ? (body as { chatId?: unknown }).chatId : undefined;
	if (typeof chatId !== "string" || chatId === "") {
		return Response.json({ error: 'Body must be {chatId: string}' }, { status: 400 });
	}

	if (!getChat(chatId)) return Response.json({ error: "Session not found" }, { status: 404 });
	if (isTurnRunning(chatId)) return Response.json({ error: "Wait for the active turn to finish before extracting" }, { status: 409 });
	// Fire-and-forget, like the trigger: the dock + the coverage panel's
	// running flags track progress; the promise never blocks the response.
	void extraction.resumeExtraction(chatId).catch((err: unknown) => {
		console.error(`[chat ${chatId}] manual extraction failed:`, err);
	});
	return Response.json({ started: true }, { status: 202 });
}