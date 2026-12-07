import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PATHS, AUTH_FILE } from "../../config.ts";
import { validateTree, verifyStore } from "../../electron/data-location.cjs";
import { isSensitivePath } from "../../electron/sensitive-paths.cjs";
import { chatStore } from "../store/chats.ts";
import { courseStore } from "../store/courses.ts";
import { graphStore } from "../store/graph.ts";
import { getGraph } from "../core/graph.ts";
import { resolveCourseScope } from "../core/courses.ts";
import { sessionMarkdown } from "../core/session-markdown.ts";
import type { ChatRecord } from "../core/contracts.ts";
import { sessionDigest } from "../core/session-digest.ts";
import { handoutRequest, selectHandoutSessions } from "../core/handouts.ts";
import { sessionResults } from "./results.ts";
import { page } from "./paging.ts";

const idSchema = z.string().regex(/^[A-Za-z0-9_-]+$/).max(200);
const paging = { cursor: z.string().optional(), pageSize: z.number().int().min(1).max(24000).optional() };
const filters = {
	course: idSchema.optional(), kind: z.enum(["teach", "practice", "notes"]).optional(),
	date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("UTC creation date, YYYY-MM-DD"),
	text: z.string().max(1000).optional(), limit: z.number().int().min(1).max(100).default(20), offset: z.number().int().min(0).default(0),
};
const forbiddenName = (file: string) => /^(?:\.?auth\.json(?:\..*)?|.*-credentials\.json(?:\..*)?)$/i.test(file);

function checkSourcePath(file: string): string {
	const absolute = path.resolve(file);
	if (!path.isAbsolute(file) || file.split(/[\\/]/).includes("..") || absolute.split(path.sep).some(forbiddenName)
		|| isSensitivePath(absolute, os.homedir(), AUTH_FILE)) throw new Error("Source path is protected");
	// Refuse every symlink component, including a registered path into a linked directory.
	let current = path.parse(absolute).root;
	for (const component of absolute.slice(current.length).split(path.sep)) {
		current = path.join(current, component);
		if (fs.lstatSync(current).isSymbolicLink()) throw new Error("Linked source paths are not allowed");
	}
	return absolute;
}

function session(id: string, notesOnly = false): ChatRecord {
	idSchema.parse(id);
	if (forbiddenName(`${id}.json`)) throw new Error("Protected session ID");
	const record = chatStore.getChat(id);
	if (!record || !Array.isArray(record.messages) || (notesOnly && record.kind !== "notes")) throw new Error("Session not found");
	return record;
}

/** Sorting, date filters and summaries read these fields; a record without them cannot be listed. */
function listable(chat: ChatRecord): ChatRecord {
	if (typeof chat.id !== "string" || typeof chat.title !== "string" || typeof chat.createdAt !== "string" || typeof chat.updatedAt !== "string") {
		throw new Error("Session not listable");
	}
	return chat;
}

/** Each chat file is isolated, as the app's own chat listing isolates its records. Unreadable or unlistable files are reported by id in `skipped`. */
function sessions(): { sessions: ChatRecord[]; skipped: string[] } {
	if (!fs.existsSync(PATHS.chats)) return { sessions: [], skipped: [] };
	const listed: ChatRecord[] = [], skipped: string[] = [];
	for (const file of fs.readdirSync(PATHS.chats)) {
		if (!/^[A-Za-z0-9_-]+\.json$/.test(file) || forbiddenName(file)) continue;
		const id = file.slice(0, -5);
		try { listed.push(listable(session(id))); } catch { skipped.push(id); }
	}
	return { sessions: listed.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)), skipped: skipped.sort() };
}

const summary = (chat: ChatRecord) => ({ id: chat.id, title: chat.title, kind: chat.kind ?? "teach",
	createdAt: chat.createdAt, updatedAt: chat.updatedAt, messageCount: chat.messages.length });

// The full managed-tree walk is recursive and synchronous, so it runs at most
// once per window per process (module scope: HTTP mode builds a server per
// request). Store identity and the data root are still checked on every call.
const TREE_CHECK_WINDOW_MS = 30_000;
let treeCheckedAt = Number.NEGATIVE_INFINITY;
let treeCheckedDir: string | null = null;

export function createMcpServer(storeId: string | null = null, expectedDataDir?: string): McpServer {
	const server = new McpServer({ name: "learnharness", version: "1.0.0" });
	const guard = () => {
		if (expectedDataDir && path.resolve(/* turbopackIgnore: true */ PATHS.data) !== path.resolve(/* turbopackIgnore: true */ expectedDataDir)) {
			throw new Error("Data directory changed");
		}
		if (storeId) verifyStore(PATHS.data, storeId);
		if (fs.existsSync(PATHS.data)) {
			if (fs.lstatSync(PATHS.data).isSymbolicLink() || fs.realpathSync(PATHS.data) !== PATHS.data) throw new Error("Unsafe data directory");
			if (treeCheckedDir !== PATHS.data || Date.now() - treeCheckedAt >= TREE_CHECK_WINDOW_MS) {
				validateTree(PATHS.data, fs, { readOnly: true });
				treeCheckedDir = PATHS.data;
				treeCheckedAt = Date.now();
			}
		}
	};
	function register<S extends z.ZodRawShape>(name: string, description: string, shape: S,
		read: (args: z.infer<z.ZodObject<S>>) => unknown, format: "json" | "markdown" | "text" = "json") {
		server.registerTool(name, { description: `${description} Output is a character page; pass nextCursor with the same arguments to continue.`,
			inputSchema: { ...shape, ...paging } as z.ZodRawShape, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
			async (args): Promise<CallToolResult> => {
				try {
					guard();
					const value = read(args as unknown as z.infer<z.ZodObject<S>>);
					const output = page(value, format, args.cursor as string | undefined, args.pageSize as number | undefined);
					return { content: [{ type: "text", text: JSON.stringify(output) }] };
				} catch (error) {
					// Do not expose filesystem paths or raw parse errors containing private input.
					console.error(`[mcp] ${name}: ${error instanceof Error ? error.message : "read failed"}`);
					return { isError: true, content: [{ type: "text", text: "Read refused: invalid request, unavailable record, or unsafe data path." }] };
				}
			});
	}
	const scope = (course?: string) => {
		if (!course) return null;
		const found = resolveCourseScope(courseStore.read(), course);
		if (!found) throw new Error("Course not found");
		return found;
	};
	const filteredSessions = (args: z.infer<z.ZodObject<typeof filters>>) => {
		const courseScope = scope(args.course);
		const found = sessions();
		const matches = found.sessions.filter(chat => (!courseScope || courseScope.sources.has(chat.id)) && (!args.kind || (chat.kind ?? "teach") === args.kind)
			&& (!args.date || chat.createdAt.startsWith(args.date)) && (!args.text ||
				`${chat.title}\n${sessionMarkdown(chat.messages, { notes: chat.kind === "notes" })}`.toLowerCase().includes(args.text.toLowerCase())));
		return { matches, skipped: found.skipped };
	};
	const listSessions = (args: z.infer<z.ZodObject<typeof filters>>) => {
		const { matches: all, skipped } = filteredSessions(args);
		return { skipped, sessions: all.slice(args.offset, args.offset + args.limit).map(summary), matched: all.length, nextOffset: args.offset + args.limit < all.length ? args.offset + args.limit : null };
	};
	const courseData = (id: string) => {
		const state = courseStore.read();
		const course = state.courses.find(course => course.id === id);
		if (!course) throw new Error("Course not found");
		const resolved = scope(id)!;
		const found = sessions();
		return { skipped: found.skipped, course, sources: [...resolved.sources], sessions: found.sessions.filter(chat => resolved.sources.has(chat.id)).map(summary) };
	};
	register("list_courses", "List courses.", {}, () => courseStore.read().courses);
	register("get_course", "Get a course, its source IDs, and session summaries (includes inherited courses).", { id: idSchema }, args => courseData(args.id));
	register("list_sessions", "List sessions, newest first. limit caps matches before character paging.", filters, listSessions);
	register("search_sessions", "Search titles and learner-visible transcripts, case-insensitively.", { ...filters, text: z.string().min(1).max(1000) }, listSessions);
	register("get_session", "Get a session transcript or structured question/answer results.", { id: idSchema, mode: z.enum(["markdown", "structured"]).default("markdown") }, args => {
		const chat = session(args.id);
		return args.mode === "structured" ? { ...summary(chat), results: sessionResults(chat) }
			: { ...summary(chat), markdown: sessionMarkdown(chat.messages, { title: chat.title, notes: chat.kind === "notes" }) };
	});
	register("get_session_results", "Get graded quiz/explain/probe/recall results, confidence, practice outcomes, and ask_user_question answers.", { id: idSchema }, args => sessionResults(session(args.id)));
	register("get_session_digest", "Get a compact grounded digest including mistakes, coverage and practice outcomes. Use chatIds or courseId.", { chatIds: z.array(idSchema).min(1).max(200).optional(), courseId: idSchema.optional() }, args => {
		const input = handoutRequest.parse({ chatIds: args.chatIds, courseId: args.courseId, template: "session" });
		const courses = courseStore.read();
		const found = sessions();
		return { skipped: found.skipped, ...sessionDigest(selectHandoutSessions(input, found.sessions, courses), { courses }) };
	});
	register("list_notes", "List notes-kind sessions.", filters, args => listSessions({ ...args, kind: "notes" }));
	register("get_note", "Get a notes-kind session as Markdown.", { id: idSchema }, args => {
		const chat = session(args.id, true);
		return sessionMarkdown(chat.messages, { title: chat.title, notes: true });
	}, "markdown");
	register("list_sources", "List imported source IDs and registered paths. Protected paths are omitted.", { course: idSchema.optional() }, args => {
		const resolved = scope(args.course);
		return graphStore.readSources().filter(source => (!resolved || resolved.sources.has(source.id)) && !forbiddenName(path.basename(source.filePath)))
			.map(({ id, filePath, importedAt }) => ({ id, filePath, importedAt }));
	});
	register("read_source", "Read a registered UTF-8 text source by ID. No arbitrary file paths. Binary files and files above 5 MiB are refused.", { id: idSchema }, args => {
		const source = graphStore.readSources().find(source => source.id === args.id);
		if (!source) throw new Error("Source not found");
		const file = checkSourcePath(source.filePath);
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.size > 5 * 1024 * 1024) throw new Error("Source is not a small text file");
			const bytes = fs.readFileSync(fd);
			if (bytes.includes(0)) throw new Error("Binary source unsupported");
			return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} finally { fs.closeSync(fd); }
	}, "text");
	register("graph_search", "Search merged graph nodes by name, statement, or alias.", { text: z.string().max(1000), course: idSchema.optional(), limit: z.number().int().min(1).max(100).default(20), offset: z.number().int().min(0).default(0) }, args => {
		const resolved = scope(args.course);
		const all = getGraph(graphStore).nodes.filter(node => (!resolved || node.provenance.some(point => resolved.sources.has(point.chatId)))
			&& [node.name, node.statement, ...node.aliases].some(text => text.toLowerCase().includes(args.text.toLowerCase())));
		return { nodes: all.slice(args.offset, args.offset + args.limit), matched: all.length, nextOffset: args.offset + args.limit < all.length ? args.offset + args.limit : null };
	});
	register("get_graph_node", "Get a merged graph node with its reasoning chains.", { id: idSchema }, args => {
		const graph = getGraph(graphStore);
		const node = graph.nodes.find(node => node.id === args.id);
		if (!node) throw new Error("Graph node not found");
		return { node, chains: graph.chains.filter(chain => chain.conclusion === args.id || chain.premises.includes(args.id)) };
	});
	for (const kind of ["session", "course"] as const) {
		server.registerResource(kind, new ResourceTemplate(`learnharness://${kind}/{id}`, { list: undefined }), { mimeType: "application/json" },
			async uri => {
				guard();
				const id = idSchema.parse(decodeURIComponent(uri.pathname.slice(1)));
				const value = kind === "course" ? courseData(id) : (() => { const chat = session(id); return { ...summary(chat), markdown: sessionMarkdown(chat.messages, { title: chat.title, notes: chat.kind === "notes" }) }; })();
				return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(page(value, "json", uri.searchParams.get("cursor") ?? "0")) }] };
			});
	}
	return server;
}
