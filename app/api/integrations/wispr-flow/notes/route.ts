import type { WisprImportRequest } from "@/src/core";
import {
	apiRequestRefusal,
	importWisprFlowNotes,
	listWisprFlowFolders,
	searchWisprFlowNotes,
	WisprFlowAuthError,
	WisprImportInputError,
} from "@/src/server";

export const dynamic = "force-dynamic";

const jsonNoStore = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request) {
	const refusal = apiRequestRefusal(request);
	if (refusal) return jsonNoStore({ error: refusal }, 403);

	const { searchParams } = new URL(request.url);
	const action = searchParams.get("action");

	if (action === "folders") {
		try {
			const folders = await listWisprFlowFolders();
			return jsonNoStore({ folders });
		} catch (error) {
			const status = error instanceof WisprFlowAuthError ? 401 : 502;
			return jsonNoStore({ error: error instanceof Error ? error.message : "Could not load Wispr Flow folders." }, status);
		}
	}

	if (action === "notes") {
		const query = searchParams.get("query") ?? undefined;
		const folderId = searchParams.get("folderId") ?? undefined;
		const folderName = searchParams.get("folderName") ?? undefined;
		const rawLimit = searchParams.get("limit");
		let limit: number | undefined;
		if (rawLimit !== null && rawLimit !== "") {
			const parsed = Number(rawLimit);
			if (!Number.isInteger(parsed) || parsed <= 0) {
				return jsonNoStore({ error: "limit must be a positive integer." }, 400);
			}
			limit = parsed;
		}
		try {
			const notes = await searchWisprFlowNotes({ query, folderId, folderName, limit });
			return jsonNoStore({ notes });
		} catch (error) {
			const status = error instanceof WisprFlowAuthError ? 401 : 502;
			return jsonNoStore({ error: error instanceof Error ? error.message : "Could not load Wispr Flow notes." }, status);
		}
	}

	return jsonNoStore({ error: "Query parameter action must be 'folders' or 'notes'." }, 400);
}

function parseImportBody(raw: unknown): WisprImportRequest {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WisprImportInputError("Invalid JSON body.");
	}
	const body = raw as Record<string, unknown>;
	const parseStringArray = (value: unknown, field: string): string[] | undefined => {
		if (value === undefined) return undefined;
		if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
			throw new WisprImportInputError(`${field} must be an array of strings.`);
		}
		return value;
	};
	if (body.includeTranscript !== undefined && typeof body.includeTranscript !== "boolean") {
		throw new WisprImportInputError("includeTranscript must be a boolean.");
	}
	if (body.courseId !== undefined && typeof body.courseId !== "string") {
		throw new WisprImportInputError("courseId must be a string.");
	}
	if (body.chatId !== undefined && typeof body.chatId !== "string") {
		throw new WisprImportInputError("chatId must be a string.");
	}
	return {
		noteIds: parseStringArray(body.noteIds, "noteIds"),
		folderIds: parseStringArray(body.folderIds, "folderIds"),
		includeTranscript: body.includeTranscript as boolean | undefined,
		courseId: body.courseId as string | undefined,
		chatId: body.chatId as string | undefined,
	};
}

export async function POST(request: Request) {
	const refusal = apiRequestRefusal(request);
	if (refusal) return jsonNoStore({ error: refusal }, 403);

	let rawBody: unknown;
	try {
		rawBody = await request.json();
	} catch {
		return jsonNoStore({ error: "Invalid JSON body." }, 400);
	}

	try {
		const importRequest = parseImportBody(rawBody);
		const result = await importWisprFlowNotes(importRequest);
		return jsonNoStore(result);
	} catch (error) {
		if (error instanceof WisprImportInputError) {
			return jsonNoStore({ error: error.message }, 400);
		}
		if (error instanceof WisprFlowAuthError) {
			return jsonNoStore({ error: error.message }, 401);
		}
		return jsonNoStore({ error: error instanceof Error ? error.message : "Could not import Wispr Flow notes." }, 502);
	}
}
