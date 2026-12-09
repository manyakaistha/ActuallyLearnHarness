import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { createWisprFlowTools, type WisprFlowToolDeps } from "../src/agent/tools/wispr-flow.ts";
import { createProberTools, createTeacherTools } from "../src/agent/tools.ts";
import { practiceTools } from "../src/agent/tools/practice.ts";
import { composeInstructions, CONVERSATION_TOOL_NAMES } from "../src/agent/teacher-agent.ts";
import { allSegmentPaths, effectivePromptSegments } from "../src/agent/prompt-segments.ts";
import type {
	WisprFlowStatus,
	WisprFolder,
	WisprImportRequest,
	WisprImportResult,
	WisprNoteSummary,
} from "../src/core/contracts/wispr-flow.ts";
import type { ChatStore, JobStore } from "../src/core/ports.ts";

function makeStatus(connected: boolean): WisprFlowStatus {
	return {
		connected,
		connecting: false,
		serverUrl: "https://api.wisprflow.ai/connect/mcp",
		expiresAt: null,
		hasRefreshToken: connected,
		tools: [],
		lastCheckedAt: "2026-12-09T00:00:00.000Z",
		error: null,
	};
}

function toolMap(ctx: { chatId: string; courseId?: string | null }, deps: Partial<WisprFlowToolDeps>) {
	return Object.fromEntries(createWisprFlowTools(ctx, deps).map((t) => [t.name, t]));
}

describe("Wispr Flow agent tools", () => {
	it("returns Settings -> Integrations guidance when disconnected without calling list/search/import", async () => {
		let listCalls = 0;
		let searchCalls = 0;
		let importCalls = 0;

		const tools = toolMap(
			{ chatId: "chat-1", courseId: "course-1" },
			{
				getWisprFlowStatus: async () => makeStatus(false),
				listWisprFlowFolders: async () => {
					listCalls++;
					return [];
				},
				searchWisprFlowNotes: async () => {
					searchCalls++;
					return [];
				},
				importWisprFlowNotes: async () => {
					importCalls++;
					return { imported: [], errors: [] };
				},
			},
		);

		const foldersRes = await tools.wispr_list_folders!.execute("call-1", {});
		assert.equal(foldersRes.isError, undefined);
		assert.deepEqual(foldersRes.details, {
			connected: false,
			message: "Wispr Flow is not connected. Ask the learner to connect it in Settings -> Integrations -> Wispr Flow.",
		});

		const searchRes = await tools.wispr_search_notes!.execute("call-2", { query: "transformers" });
		assert.equal(searchRes.isError, undefined);
		assert.deepEqual(searchRes.details, {
			connected: false,
			message: "Wispr Flow is not connected. Ask the learner to connect it in Settings -> Integrations -> Wispr Flow.",
		});

		assert.equal(listCalls, 0);
		assert.equal(searchCalls, 0);
		assert.equal(importCalls, 0);
	});

	it("wispr_list_folders and wispr_search_notes return read-only folders and note summaries without importing", async () => {
		const folders: WisprFolder[] = [
			{ id: "folder-yt", name: "YouTube Notes", noteCount: 12 },
			{ id: "folder-lec", name: "Lectures", noteCount: 4 },
		];
		const notes: WisprNoteSummary[] = [
			{
				id: "note-1",
				title: "Attention Is All You Need walkthrough",
				folderId: "folder-yt",
				folderName: "YouTube Notes",
				createdAt: "2026-12-01T10:00:00.000Z",
				snippet: "Notes on scaled dot-product attention and Q/K/V projections.",
			},
		];
		const searchParamsSeen: Array<Parameters<WisprFlowToolDeps["searchWisprFlowNotes"]>[0]> = [];
		let importCalls = 0;

		const tools = toolMap(
			{ chatId: "chat-2" },
			{
				getWisprFlowStatus: async () => makeStatus(true),
				listWisprFlowFolders: async () => folders,
				searchWisprFlowNotes: async (params) => {
					searchParamsSeen.push(params);
					return notes;
				},
				importWisprFlowNotes: async () => {
					importCalls++;
					return { imported: [], errors: [] };
				},
			},
		);

		const listResult = await tools.wispr_list_folders!.execute("call-list", {});
		assert.deepEqual(listResult.details, { connected: true, folders });

		const defaultLimitResult = await tools.wispr_search_notes!.execute("call-search-1", {
			query: "attention",
			folderId: "folder-yt",
		});
		assert.deepEqual(searchParamsSeen[0], {
			query: "attention",
			folderId: "folder-yt",
			folderName: undefined,
			limit: 20,
		});
		assert.deepEqual(defaultLimitResult.details, {
			connected: true,
			notes,
			note: "These are summaries only. Ask the learner to explicitly choose which noteIds or folderIds to import before calling wispr_import_notes.",
		});

		await tools.wispr_search_notes!.execute("call-search-2", {
			folderName: "YouTube Notes",
			limit: 5,
		});
		assert.deepEqual(searchParamsSeen[1], {
			query: undefined,
			folderId: undefined,
			folderName: "YouTube Notes",
			limit: 5,
		});
		assert.equal(importCalls, 0);
	});

	it("wispr_import_notes rejects unconfirmed calls and empty targets with isError: true", async () => {
		let importCalls = 0;
		const tools = toolMap(
			{ chatId: "chat-3", courseId: "course-3" },
			{
				importWisprFlowNotes: async () => {
					importCalls++;
					return { imported: [], errors: [] };
				},
			},
		);

		const unconfirmed = await tools.wispr_import_notes!.execute("call-imp-1", {
			userConfirmed: false,
			noteIds: ["note-1"],
		});
		assert.equal(unconfirmed.isError, true);
		assert.match((unconfirmed.content[0] as { text: string }).text, /ask_user_question/);

		const emptyTargets = await tools.wispr_import_notes!.execute("call-imp-2", {
			userConfirmed: true,
		});
		assert.equal(emptyTargets.isError, true);

		const blankArrays = await tools.wispr_import_notes!.execute("call-imp-3", {
			userConfirmed: true,
			noteIds: ["   "],
			folderIds: [],
		});
		assert.equal(blankArrays.isError, true);

		assert.equal(importCalls, 0);
	});

	it("wispr_import_notes forwards confirmed selection with includeTranscript: true, courseId, and chatId", async () => {
		const requests: WisprImportRequest[] = [];
		const mockResult: WisprImportResult = {
			imported: [
				{
					noteId: "note-1",
					title: "Backprop intuition",
					folderName: "YouTube Notes",
					filePath: "/sources/wispr/backprop-intuition.md",
					displayPath: "wispr/backprop-intuition.md",
					sourceId: "src-1",
					includedTranscript: true,
					updated: false,
				},
			],
			errors: [],
		};

		const tools = toolMap(
			{ chatId: "chat-4", courseId: "course-ml" },
			{
				importWisprFlowNotes: async (req) => {
					requests.push(req);
					return mockResult;
				},
			},
		);

		const res = await tools.wispr_import_notes!.execute("call-imp-ok", {
			userConfirmed: true,
			noteIds: ["note-1"],
			folderIds: ["folder-yt"],
		});
		assert.equal(res.isError, undefined);
		assert.deepEqual(requests[0], {
			noteIds: ["note-1"],
			folderIds: ["folder-yt"],
			includeTranscript: true,
			courseId: "course-ml",
			chatId: "chat-4",
		});
		assert.deepEqual(res.details, {
			imported: mockResult.imported,
			errors: mockResult.errors,
			tip: "The imported Markdown transcripts are now saved in the LearnHarness source folder and attached to this session. Use the read tool on each filePath to study and teach from them.",
		});

		await tools.wispr_import_notes!.execute("call-imp-no-transcript", {
			userConfirmed: true,
			folderIds: ["folder-yt"],
			includeTranscript: false,
		});
		assert.deepEqual(requests[1], {
			folderIds: ["folder-yt"],
			includeTranscript: false,
			courseId: "course-ml",
			chatId: "chat-4",
		});
	});
});

describe("Wispr Flow prompt instructions & agent wiring", () => {
	it("composes shared/25-wispr-flow.md into prober, teacher, and practice instructions", () => {
		const fragment = fs.readFileSync(
			path.resolve("src/agent/prompts/shared/25-wispr-flow.md"),
			"utf-8",
		).trim();

		assert.ok(allSegmentPaths().includes("shared/25-wispr-flow.md"));
		for (const agent of ["prober", "teacher", "practice"] as const) {
			const segments = effectivePromptSegments(agent, {});
			assert.ok(
				segments.some((s) => s.path === "shared/25-wispr-flow.md" && s.shared),
				`${agent} must include shared/25-wispr-flow.md`,
			);
			const instructions = composeInstructions(agent);
			assert.ok(instructions.includes(fragment), `${agent} composed instructions must include 25-wispr-flow.md`);
		}
	});

	it("reserves all 3 Wispr Flow tool names in CONVERSATION_TOOL_NAMES and wires them into prober, teacher, and practice", () => {
		for (const name of ["wispr_list_folders", "wispr_search_notes", "wispr_import_notes"] as const) {
			assert.ok(
				(CONVERSATION_TOOL_NAMES as readonly string[]).includes(name),
				`CONVERSATION_TOOL_NAMES must include ${name}`,
			);
		}

		const chatStore = { getChat: () => null } as unknown as ChatStore;
		const jobStore = {} as unknown as JobStore;

		const prober = createProberTools({
			chatId: "chat-p",
			chatStore,
			deliver: () => {},
			jobStore,
			spawn: () => {},
		});
		const teacher = createTeacherTools({
			chatId: "chat-t",
			chatStore,
			jobStore,
			spawn: () => {},
		});
		const practice = practiceTools({
			chatId: "chat-pr",
			chatStore,
		});

		for (const [label, registry] of [
			["prober", prober],
			["teacher", teacher],
			["practice", practice],
		] as const) {
			for (const name of ["wispr_list_folders", "wispr_search_notes", "wispr_import_notes"]) {
				assert.ok(registry[name], `${label} toolset must expose ${name}`);
			}
		}
	});
});
