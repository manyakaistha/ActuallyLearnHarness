import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
	WisprFlowStatus,
	WisprFolder,
	WisprNoteDetail,
	WisprNoteSummary,
} from "../core/contracts/wispr-flow.ts";
import {
	getWisprFlowAccessToken,
	getWisprFlowStatus,
	recordWisprFlowError,
	updateWisprFlowCachedTools,
} from "./wispr-flow-auth.ts";

type ListToolsResult = Awaited<ReturnType<Client["listTools"]>>;
type McpTool = ListToolsResult["tools"][number];
type CallToolResult = Awaited<ReturnType<Client["callTool"]>>;

const WRITE_TOOL_PREFIX = /^(?:create|add|insert|update|edit|modify|delete|remove|archive|move|rename|share|publish|write|append|set)_/i;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isUnauthorizedError(error: unknown): boolean {
	if (error instanceof StreamableHTTPError && error.code === 401) return true;
	if (isRecord(error) && (error.code === 401 || error.status === 401)) return true;
	const message = error instanceof Error ? error.message : String(error);
	return /\b401\b|unauthorized|invalid_token/i.test(message);
}

async function listAllTools(client: Client): Promise<McpTool[]> {
	const tools: McpTool[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 20; page++) {
		const res = await client.listTools(cursor ? { cursor } : undefined);
		tools.push(...res.tools);
		if (!res.nextCursor) break;
		cursor = res.nextCursor;
	}
	return tools;
}

async function withWisprMcpClient<T>(fn: (client: Client, tools: McpTool[]) => Promise<T>): Promise<T> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const { accessToken, serverUrl } = await getWisprFlowAccessToken(attempt === 1);
		const transport = new StreamableHTTPClientTransport(new URL(serverUrl), {
			requestInit: {
				headers: {
					Authorization: `Bearer ${accessToken}`,
				},
			},
		});
		const client = new Client({ name: "learnharness-red", version: "0.8.0" });
		try {
			await client.connect(transport);
			const tools = await listAllTools(client);
			updateWisprFlowCachedTools(
				tools.map((tool) => ({
					name: tool.name,
					...(tool.description ? { description: tool.description } : {}),
				})),
			);
			return await fn(client, tools);
		} catch (error) {
			if (attempt === 0 && isUnauthorizedError(error)) {
				continue;
			}
			const message = error instanceof Error ? error.message : String(error);
			recordWisprFlowError(message);
			throw error;
		} finally {
			await client.close().catch(() => undefined);
		}
	}
	throw new Error("Unreachable MCP retry loop");
}

function schemaProperties(tool: McpTool): Record<string, Record<string, unknown>> {
	const props = tool.inputSchema?.properties;
	if (!isRecord(props)) return {};
	const out: Record<string, Record<string, unknown>> = {};
	for (const [key, val] of Object.entries(props)) {
		out[key] = isRecord(val) ? val : {};
	}
	return out;
}

function requiredKeys(tool: McpTool): Set<string> {
	return new Set(Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : []);
}

function pickKey(props: Record<string, Record<string, unknown>>, candidates: readonly string[]): string | undefined {
	for (const candidate of candidates) {
		if (Object.hasOwn(props, candidate)) return candidate;
	}
	const lowerLookup = new Map<string, string>();
	for (const key of Object.keys(props)) lowerLookup.set(key.toLowerCase(), key);
	for (const candidate of candidates) {
		const match = lowerLookup.get(candidate.toLowerCase());
		if (match) return match;
	}
	return undefined;
}

function extractTextFromResult(result: CallToolResult): string[] {
	const texts: string[] = [];
	if ("content" in result && Array.isArray(result.content)) {
		for (const block of result.content) {
			if (!isRecord(block)) continue;
			if (block.type === "text" && typeof block.text === "string") {
				texts.push(block.text);
			} else if (block.type === "resource" && isRecord(block.resource) && typeof block.resource.text === "string") {
				texts.push(block.resource.text);
			}
		}
	}
	return texts;
}

function parseToolResult(result: CallToolResult): { structured: unknown; texts: string[] } {
	const texts = extractTextFromResult(result);
	if ("isError" in result && result.isError) {
		const message = texts.join("\n").trim() || "Wispr Flow MCP tool call returned an error.";
		throw new Error(message);
	}
	if ("structuredContent" in result && result.structuredContent !== undefined && result.structuredContent !== null) {
		return { structured: result.structuredContent, texts };
	}
	if (texts.length === 1) {
		try {
			return { structured: JSON.parse(texts[0]!), texts };
		} catch {
			return { structured: null, texts };
		}
	}
	if (texts.length > 1) {
		const parsedItems: unknown[] = [];
		let allJson = true;
		for (const text of texts) {
			try {
				parsedItems.push(JSON.parse(text));
			} catch {
				allJson = false;
				break;
			}
		}
		if (allJson) {
			return { structured: parsedItems.length === 1 ? parsedItems[0] : parsedItems, texts };
		}
	}
	return { structured: null, texts };
}

function unwrapArray(value: unknown, keys: readonly string[]): unknown[] {
	if (Array.isArray(value)) return value;
	if (!isRecord(value)) return [];
	for (const key of keys) {
		if (Array.isArray(value[key])) return value[key] as unknown[];
	}
	if (isRecord(value.data)) {
		for (const key of keys) {
			if (Array.isArray(value.data[key])) return value.data[key] as unknown[];
		}
	}
	return [];
}

function unwrapObject(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
	if (Array.isArray(value)) {
		return value.length > 0 && isRecord(value[0]) ? value[0] : null;
	}
	if (!isRecord(value)) return null;
	for (const key of keys) {
		if (isRecord(value[key])) return value[key] as Record<string, unknown>;
	}
	return value;
}

function findFolderTool(tools: readonly McpTool[]): McpTool | undefined {
	let best: { tool: McpTool; score: number } | undefined;
	for (const tool of tools) {
		const name = tool.name.toLowerCase();
		if (WRITE_TOOL_PREFIX.test(name)) continue;
		const desc = (tool.description ?? "").toLowerCase();
		let score = 0;
		if (name === "list_folders") score = 100;
		else if (name === "get_folders") score = 95;
		else if (name === "folders") score = 90;
		else if (name === "list_collections") score = 85;
		else if (name === "get_collections") score = 80;
		else if ((name.includes("folder") || name.includes("collection")) && !name.includes("note") && !name.includes("meeting")) score = 70;
		else if (name.includes("folder")) score = 55;
		else if (desc.includes("list folders") || desc.includes("get folders")) score = 40;
		else if (desc.includes("folder")) score = 20;

		if (score > 0 && (!best || score > best.score)) {
			best = { tool, score };
		}
	}
	return best?.tool;
}

function findNotesTool(tools: readonly McpTool[], hasQuery: boolean): McpTool | undefined {
	let best: { tool: McpTool; score: number } | undefined;
	for (const tool of tools) {
		const name = tool.name.toLowerCase();
		if (WRITE_TOOL_PREFIX.test(name)) continue;
		if ((name === "list_folders" || name === "get_folders" || name.includes("folder")) && !name.includes("note") && !name.includes("meeting")) {
			continue;
		}
		if (name.includes("transcript") && !name.includes("note") && !name.includes("meeting") && !name.includes("list") && !name.includes("search")) {
			continue;
		}
		const props = schemaProperties(tool);
		const hasQueryProp = Boolean(pickKey(props, ["query", "q", "search", "search_query", "searchQuery", "keyword", "keywords", "term"]));
		const hasIdOnly = Boolean(pickKey(props, ["note_id", "noteId", "meeting_id", "meetingId"])) && !hasQueryProp && !name.includes("list") && !name.includes("search");
		if (hasIdOnly) continue;

		let score = 0;
		if (hasQuery) {
			if (name === "search_notes") score = 100;
			else if (name === "search_meetings") score = 95;
			else if (name === "find_notes") score = 92;
			else if (name === "query_notes") score = 90;
			else if (name === "search_scratchpads" || name === "search_scratchpad") score = 86;
			else if (name === "list_notes") score = 76;
			else if (name === "get_notes") score = 74;
			else if (name === "list_meetings") score = 72;
			else if (name === "list_scratchpads" || name === "list_scratchpad") score = 70;
		} else {
			if (name === "list_notes") score = 100;
			else if (name === "get_notes") score = 98;
			else if (name === "list_meetings") score = 95;
			else if (name === "list_scratchpads" || name === "list_scratchpad") score = 92;
			else if (name === "list_dictations") score = 90;
			else if (name === "search_notes") score = 82;
			else if (name === "search_meetings") score = 78;
			else if (name === "find_notes") score = 76;
			else if (name === "query_notes") score = 74;
		}

		if (score === 0) {
			const desc = (tool.description ?? "").toLowerCase();
			const isCollectionAction = /(?:list|search|find|query|get|fetch|browse)/.test(name) || /(?:list|search|find|query)/.test(desc);
			const isNoteDomain = /(?:note|meeting|scratchpad|dictation|flow)/.test(name) || /(?:note|meeting|scratchpad|dictation)/.test(desc);
			if (isCollectionAction && isNoteDomain && !/^(?:get|read|fetch|view)_(?:note|meeting|scratchpad|transcript)$/.test(name)) {
				score = 50 + (hasQuery && hasQueryProp ? 15 : 0);
			}
		}

		if (score > 0 && (!best || score > best.score)) {
			best = { tool, score };
		}
	}
	return best?.tool;
}

function findNoteDetailTool(tools: readonly McpTool[]): McpTool | undefined {
	let best: { tool: McpTool; score: number } | undefined;
	for (const tool of tools) {
		const name = tool.name.toLowerCase();
		if (WRITE_TOOL_PREFIX.test(name)) continue;
		if (name.startsWith("list_") || name.startsWith("search_") || name.startsWith("find_")) continue;
		if (name.includes("transcript") && !name.includes("note") && !name.includes("meeting")) continue;

		const props = schemaProperties(tool);
		const hasIdProp = Boolean(pickKey(props, ["note_id", "noteId", "meeting_id", "meetingId", "scratchpad_id", "scratchpadId", "id", "item_id", "itemId"]));

		let score = 0;
		if (name === "get_note") score = 100;
		else if (name === "read_note") score = 98;
		else if (name === "get_note_detail" || name === "get_note_details") score = 96;
		else if (name === "get_meeting") score = 92;
		else if (name === "read_meeting") score = 90;
		else if (name === "get_scratchpad" || name === "read_scratchpad") score = 88;
		else if (name === "fetch_note") score = 85;
		else if (/^(?:get|read|fetch|view|show)_/.test(name) && /(?:note|meeting|scratchpad|dictation)/.test(name) && !name.includes("transcript")) {
			score = hasIdProp ? 78 : 65;
		} else if (hasIdProp && /(?:note|meeting|scratchpad)/.test((tool.description ?? "").toLowerCase())) {
			score = 45;
		}

		if (score > 0 && (!best || score > best.score)) {
			best = { tool, score };
		}
	}
	return best?.tool;
}

function findTranscriptTool(tools: readonly McpTool[], excludeName?: string): McpTool | undefined {
	let best: { tool: McpTool; score: number } | undefined;
	for (const tool of tools) {
		if (tool.name === excludeName) continue;
		const name = tool.name.toLowerCase();
		if (WRITE_TOOL_PREFIX.test(name) || name.startsWith("list_") || name.startsWith("search_")) continue;
		let score = 0;
		if (name === "get_transcript") score = 100;
		else if (name === "get_note_transcript") score = 96;
		else if (name === "get_meeting_transcript") score = 94;
		else if (name === "read_transcript" || name === "fetch_transcript") score = 90;
		else if (name.includes("transcript")) score = 70;
		else if ((tool.description ?? "").toLowerCase().includes("transcript") && /^(?:get|read|fetch)_/.test(name)) score = 40;

		if (score > 0 && (!best || score > best.score)) {
			best = { tool, score };
		}
	}
	return best?.tool;
}

function mapFolder(raw: unknown): WisprFolder | null {
	if (typeof raw === "string" && raw.trim()) {
		return { id: raw.trim(), name: raw.trim() };
	}
	if (!isRecord(raw)) return null;
	const id = asString(raw.id) ?? asString(raw.folder_id) ?? asString(raw.folderId) ?? asString(raw.collection_id) ?? asString(raw.name);
	const name = asString(raw.name) ?? asString(raw.title) ?? asString(raw.label) ?? id;
	if (!id || !name) return null;
	const noteCount = asNumber(raw.noteCount) ?? asNumber(raw.note_count) ?? asNumber(raw.count) ?? asNumber(raw.item_count);
	const shared = typeof raw.shared === "boolean" ? raw.shared : typeof raw.is_shared === "boolean" ? raw.is_shared : undefined;
	return {
		id,
		name,
		...(noteCount !== undefined ? { noteCount } : {}),
		...(shared !== undefined ? { shared } : {}),
	};
}

function normalizeKind(raw: unknown): WisprNoteSummary["kind"] {
	if (typeof raw !== "string") return undefined;
	const lower = raw.toLowerCase();
	if (lower.includes("meeting")) return "meeting";
	if (lower.includes("scratchpad")) return "scratchpad";
	if (lower.includes("note") || lower.includes("dictation")) return "note";
	return "other";
}

function mapNoteSummary(raw: unknown): WisprNoteSummary | null {
	if (!isRecord(raw)) return null;
	const id = asString(raw.id) ?? asString(raw.note_id) ?? asString(raw.noteId) ?? asString(raw.meeting_id) ?? asString(raw.meetingId) ?? asString(raw.uuid);
	if (!id) return null;
	const title = asString(raw.title) ?? asString(raw.name) ?? asString(raw.subject) ?? asString(raw.heading) ?? "Untitled Note";
	const folderObj = isRecord(raw.folder) ? raw.folder : null;
	const folderId = asString(raw.folderId)
		?? asString(raw.folder_id)
		?? asString(raw.collection_id)
		?? asString(raw.collectionId)
		?? (folderObj ? asString(folderObj.id) : undefined);
	const folderName = asString(raw.folderName)
		?? asString(raw.folder_name)
		?? asString(raw.collection_name)
		?? (folderObj ? asString(folderObj.name) ?? asString(folderObj.title) : undefined)
		?? (typeof raw.folder === "string" && raw.folder.trim() ? raw.folder.trim() : undefined);
	const createdAt = asString(raw.createdAt) ?? asString(raw.created_at) ?? asString(raw.date) ?? asString(raw.timestamp);
	const updatedAt = asString(raw.updatedAt) ?? asString(raw.updated_at) ?? asString(raw.modified_at);
	const kind = normalizeKind(raw.kind ?? raw.type ?? raw.note_type ?? raw.category);
	const snippet = asString(raw.snippet) ?? asString(raw.preview) ?? asString(raw.excerpt) ?? asString(raw.summary);
	return {
		id,
		title,
		...(folderId ? { folderId } : {}),
		...(folderName ? { folderName } : {}),
		...(createdAt ? { createdAt } : {}),
		...(updatedAt ? { updatedAt } : {}),
		...(kind ? { kind } : {}),
		...(snippet ? { snippet } : {}),
	};
}

function formatTranscriptValue(raw: unknown): string | undefined {
	if (typeof raw === "string") {
		return raw.trim() ? raw.trim() : undefined;
	}
	if (Array.isArray(raw)) {
		const lines: string[] = [];
		for (const item of raw) {
			if (typeof item === "string" && item.trim()) {
				lines.push(item.trim());
			} else if (isRecord(item)) {
				const text = asString(item.text) ?? asString(item.content) ?? asString(item.utterance);
				if (!text) continue;
				const speaker = asString(item.speaker) ?? asString(item.author) ?? asString(item.name);
				lines.push(speaker ? `${speaker}: ${text}` : text);
			}
		}
		return lines.length > 0 ? lines.join("\n") : undefined;
	}
	if (isRecord(raw)) {
		return formatTranscriptValue(raw.transcript ?? raw.text ?? raw.content ?? raw.segments ?? raw.utterances);
	}
	return undefined;
}

function mapActionItems(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const items: string[] = [];
	for (const entry of raw) {
		if (typeof entry === "string" && entry.trim()) {
			items.push(entry.trim());
		} else if (isRecord(entry)) {
			const text = asString(entry.text) ?? asString(entry.title) ?? asString(entry.description) ?? asString(entry.item);
			if (text) items.push(text);
		}
	}
	return items.length > 0 ? items : undefined;
}

function extractTitleFromMarkdown(text: string): string | undefined {
	const match = /^#\s+(.+)$/m.exec(text);
	return match?.[1]?.trim() ? match[1].trim() : undefined;
}

export async function testWisprFlowConnection(): Promise<WisprFlowStatus> {
	return withWisprMcpClient(async () => {
		return getWisprFlowStatus();
	});
}

export async function listWisprFlowFolders(): Promise<WisprFolder[]> {
	return withWisprMcpClient(async (client, tools) => {
		const folderTool = findFolderTool(tools);
		if (!folderTool) return [];
		const props = schemaProperties(folderTool);
		const args: Record<string, unknown> = {};
		const limitKey = pickKey(props, ["limit", "max_results", "maxResults", "page_size", "pageSize"]);
		if (limitKey) args[limitKey] = 200;

		const result = await client.callTool({ name: folderTool.name, arguments: args });
		const { structured } = parseToolResult(result);
		const items = unwrapArray(structured, ["folders", "collections", "items", "results", "data"]);
		const folders: WisprFolder[] = [];
		const seen = new Set<string>();
		for (const item of items) {
			const mapped = mapFolder(item);
			if (mapped && !seen.has(mapped.id)) {
				seen.add(mapped.id);
				folders.push(mapped);
			}
		}
		return folders;
	});
}

export async function searchWisprFlowNotes(params?: {
	query?: string;
	folderId?: string;
	folderName?: string;
	limit?: number;
}): Promise<WisprNoteSummary[]> {
	return withWisprMcpClient(async (client, tools) => {
		const hasQuery = Boolean(params?.query?.trim());
		const notesTool = findNotesTool(tools, hasQuery);
		if (!notesTool) {
			throw new Error("Connected Wispr Flow MCP server does not expose a note listing or search tool.");
		}

		const props = schemaProperties(notesTool);
		const req = requiredKeys(notesTool);
		const args: Record<string, unknown> = {};

		const queryKey = pickKey(props, ["query", "q", "search", "search_query", "searchQuery", "keyword", "keywords", "term", "text"]);
		if (queryKey) {
			if (params?.query !== undefined) args[queryKey] = params.query;
			else if (req.has(queryKey)) args[queryKey] = "";
		}

		const folderIdKey = pickKey(props, ["folder_id", "folderId", "collection_id", "collectionId"]);
		if (folderIdKey && params?.folderId !== undefined) {
			args[folderIdKey] = params.folderId;
		}

		const folderNameKey = pickKey(props, ["folder_name", "folderName", "folder", "collection"]);
		if (folderNameKey) {
			if (params?.folderName !== undefined) args[folderNameKey] = params.folderName;
			else if (params?.folderId !== undefined && !folderIdKey) args[folderNameKey] = params.folderId;
		}

		const limitKey = pickKey(props, ["limit", "max_results", "maxResults", "page_size", "pageSize", "count", "top_k", "topK"]);
		if (limitKey && params?.limit !== undefined) {
			args[limitKey] = params.limit;
		}

		const result = await client.callTool({ name: notesTool.name, arguments: args });
		const { structured } = parseToolResult(result);
		const items = unwrapArray(structured, ["notes", "meetings", "scratchpads", "items", "results", "entries", "data"]);
		let summaries = items.map(mapNoteSummary).filter((item): item is WisprNoteSummary => item !== null);

		if (params?.folderId && !folderIdKey && !folderNameKey) {
			summaries = summaries.filter((n) => n.folderId === params.folderId || n.folderName === params.folderId);
		}
		if (params?.folderName && !folderNameKey) {
			const wanted = params.folderName.toLowerCase();
			summaries = summaries.filter((n) => n.folderName?.toLowerCase() === wanted);
		}
		if (params?.limit !== undefined && params.limit > 0) {
			summaries = summaries.slice(0, params.limit);
		}
		return summaries;
	});
}

export async function getWisprFlowNoteDetail(
	noteId: string,
	opts?: { includeTranscript?: boolean },
): Promise<WisprNoteDetail> {
	const trimmedId = noteId.trim();
	if (!trimmedId) throw new Error("Note ID is required.");
	const includeTranscript = opts?.includeTranscript !== false;

	return withWisprMcpClient(async (client, tools) => {
		const detailTool = findNoteDetailTool(tools);
		if (!detailTool) {
			throw new Error("Connected Wispr Flow MCP server does not expose a note detail tool.");
		}

		const props = schemaProperties(detailTool);
		const args: Record<string, unknown> = {};
		const idKey = pickKey(props, ["note_id", "noteId", "meeting_id", "meetingId", "scratchpad_id", "scratchpadId", "id", "item_id", "itemId"]) ?? "note_id";
		args[idKey] = trimmedId;

		const transcriptFlagKey = pickKey(props, ["include_transcript", "includeTranscript", "with_transcript", "withTranscript", "include_audio_transcript"]);
		if (transcriptFlagKey) {
			args[transcriptFlagKey] = includeTranscript;
		} else if (Object.hasOwn(props, "transcript") && props.transcript?.type === "boolean") {
			args.transcript = includeTranscript;
		}

		const result = await client.callTool({ name: detailTool.name, arguments: args });
		const { structured, texts } = parseToolResult(result);
		const obj = unwrapObject(structured, ["note", "meeting", "scratchpad", "item", "data"]);

		let detail: WisprNoteDetail;
		if (obj) {
			const base = mapNoteSummary(obj) ?? {
				id: trimmedId,
				title: asString(obj.title) ?? asString(obj.name) ?? "Untitled Note",
			};
			const summary = asString(obj.summary) ?? asString(obj.overview);
			const notes = asString(obj.notes) ?? asString(obj.content) ?? asString(obj.markdown) ?? asString(obj.body) ?? asString(obj.text);
			const rawText = asString(obj.rawText) ?? asString(obj.raw_text) ?? (texts.length > 0 ? texts.join("\n\n") : undefined);
			const actionItems = mapActionItems(obj.actionItems ?? obj.action_items ?? obj.tasks ?? obj.todos);
			const transcript = includeTranscript
				? formatTranscriptValue(obj.transcript ?? obj.transcript_text ?? obj.transcriptSegments ?? obj.transcript_segments)
				: undefined;
			detail = {
				...base,
				id: base.id || trimmedId,
				...(summary ? { summary } : {}),
				...(notes ? { notes } : {}),
				...(actionItems ? { actionItems } : {}),
				...(transcript ? { transcript } : {}),
				...(rawText ? { rawText } : {}),
			};
		} else {
			const plainText = texts.join("\n\n").trim();
			detail = {
				id: trimmedId,
				title: extractTitleFromMarkdown(plainText) ?? "Untitled Note",
				...(plainText ? { notes: plainText, rawText: plainText } : {}),
			};
		}

		if (includeTranscript && !detail.transcript) {
			const transcriptTool = findTranscriptTool(tools, detailTool.name);
			if (transcriptTool) {
				const tProps = schemaProperties(transcriptTool);
				const tArgs: Record<string, unknown> = {};
				const tIdKey = pickKey(tProps, ["note_id", "noteId", "meeting_id", "meetingId", "id", "item_id", "itemId"]) ?? "note_id";
				tArgs[tIdKey] = trimmedId;
				try {
					const tResult = await client.callTool({ name: transcriptTool.name, arguments: tArgs });
					const { structured: tStructured, texts: tTexts } = parseToolResult(tResult);
					const extracted = formatTranscriptValue(tStructured) ?? (tTexts.join("\n").trim() || undefined);
					if (extracted) {
						detail.transcript = extracted;
					}
				} catch {
					// Keep note detail even if an auxiliary transcript tool fails.
				}
			}
		}

		if (!includeTranscript) {
			delete detail.transcript;
		}
		return detail;
	});
}
