import { Type, type Static } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
	WisprFlowStatus,
	WisprFolder,
	WisprImportRequest,
	WisprImportResult,
	WisprNoteSummary,
} from "../../core/contracts/wispr-flow.ts";
import { invalidInputResult, serverExecute } from "../tool-execute.ts";

const WISPR_DISCONNECTED_MESSAGE =
	"Wispr Flow is not connected. Ask the learner to connect it in Settings -> Integrations -> Wispr Flow.";

const WISPR_SEARCH_NOTE =
	"These are summaries only. Ask the learner to explicitly choose which noteIds or folderIds to import before calling wispr_import_notes.";

const WISPR_IMPORT_TIP =
	"The imported Markdown transcripts are now saved in the LearnHarness source folder and attached to this session. Use the read tool on each filePath to study and teach from them.";

export interface WisprFlowToolContext {
	chatId: string;
	courseId?: string | null;
}

export interface WisprFlowToolDeps {
	getWisprFlowStatus: () => Promise<WisprFlowStatus>;
	listWisprFlowFolders: () => Promise<WisprFolder[]>;
	searchWisprFlowNotes: (params?: {
		query?: string;
		folderId?: string;
		folderName?: string;
		limit?: number;
	}) => Promise<WisprNoteSummary[]>;
	importWisprFlowNotes: (request: WisprImportRequest) => Promise<WisprImportResult>;
}

let registeredDeps: WisprFlowToolDeps | null = null;

export function setWisprFlowToolDeps(deps: WisprFlowToolDeps): void {
	registeredDeps = deps;
}

const unconfiguredStatus = (): WisprFlowStatus => ({
	connected: false,
	connecting: false,
	serverUrl: "",
	expiresAt: null,
	hasRefreshToken: false,
	tools: [],
	lastCheckedAt: null,
	error: null,
});

const defaultDeps: WisprFlowToolDeps = {
	getWisprFlowStatus: async () => (registeredDeps ? registeredDeps.getWisprFlowStatus() : unconfiguredStatus()),
	listWisprFlowFolders: async () => {
		if (!registeredDeps) throw new Error(WISPR_DISCONNECTED_MESSAGE);
		return registeredDeps.listWisprFlowFolders();
	},
	searchWisprFlowNotes: async (params) => {
		if (!registeredDeps) throw new Error(WISPR_DISCONNECTED_MESSAGE);
		return registeredDeps.searchWisprFlowNotes(params);
	},
	importWisprFlowNotes: async (request) => {
		if (!registeredDeps) throw new Error(WISPR_DISCONNECTED_MESSAGE);
		return registeredDeps.importWisprFlowNotes(request);
	},
};

const listFoldersInput = Type.Object({});

const searchNotesInput = Type.Object({
	query: Type.Optional(
		Type.String({
			description: "Optional topic or keyword query to match Wispr Flow note titles, summaries, or snippets.",
		}),
	),
	folderId: Type.Optional(
		Type.String({
			description: "Optional Wispr Flow folder ID to filter results.",
		}),
	),
	folderName: Type.Optional(
		Type.String({
			description: "Optional Wispr Flow folder name to filter results.",
		}),
	),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Maximum number of note summaries to return (defaults to 20).",
		}),
	),
});

const importNotesInput = Type.Object({
	userConfirmed: Type.Boolean({
		description: "Must be true ONLY after the learner has explicitly chosen/confirmed these exact notes or folders.",
	}),
	noteIds: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Exact Wispr Flow note IDs explicitly selected by the learner for import.",
		}),
	),
	folderIds: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Exact Wispr Flow folder IDs explicitly selected by the learner for import.",
		}),
	),
	includeTranscript: Type.Optional(
		Type.Boolean({
			description: "Whether to include the full transcript in the saved Markdown source files (defaults to true).",
		}),
	),
});

function nonEmptyIds(ids: readonly string[] | undefined): string[] {
	return (ids ?? []).map((id) => id.trim()).filter((id) => id.length > 0);
}

/**
 * Create the 3 focused Wispr Flow agent tools:
 * - `wispr_list_folders` (read-only folder discovery)
 * - `wispr_search_notes` (read-only summary search)
 * - `wispr_import_notes` (explicitly user-confirmed import to LearnHarness sources)
 */
export function createWisprFlowTools(
	ctx: WisprFlowToolContext,
	deps?: Partial<WisprFlowToolDeps>,
): AgentTool<any>[] {
	const resolvedDeps: WisprFlowToolDeps = {
		getWisprFlowStatus: deps?.getWisprFlowStatus ?? defaultDeps.getWisprFlowStatus,
		listWisprFlowFolders: deps?.listWisprFlowFolders ?? defaultDeps.listWisprFlowFolders,
		searchWisprFlowNotes: deps?.searchWisprFlowNotes ?? defaultDeps.searchWisprFlowNotes,
		importWisprFlowNotes: deps?.importWisprFlowNotes ?? defaultDeps.importWisprFlowNotes,
	};

	const listFoldersTool: AgentTool<typeof listFoldersInput> = {
		name: "wispr_list_folders",
		label: "wispr_list_folders",
		description:
			"List the learner's Wispr Flow folders (read-only). Checks connection status first and never imports any notes.",
		parameters: listFoldersInput,
		execute: serverExecute("wispr_list_folders", listFoldersInput, async () => {
			const status = await resolvedDeps.getWisprFlowStatus();
			if (!status.connected) {
				return { connected: false, message: WISPR_DISCONNECTED_MESSAGE };
			}
			const folders = await resolvedDeps.listWisprFlowFolders();
			return { connected: true, folders };
		}),
	};

	const searchNotesTool: AgentTool<typeof searchNotesInput> = {
		name: "wispr_search_notes",
		label: "wispr_search_notes",
		description:
			"Search the learner's Wispr Flow notes by query, folderId, or folderName (read-only). Returns note summaries only so the learner can explicitly choose which notes or folders to import.",
		parameters: searchNotesInput,
		execute: serverExecute("wispr_search_notes", searchNotesInput, async (input) => {
			const status = await resolvedDeps.getWisprFlowStatus();
			if (!status.connected) {
				return { connected: false, message: WISPR_DISCONNECTED_MESSAGE };
			}
			const notes = await resolvedDeps.searchWisprFlowNotes({
				query: input.query,
				folderId: input.folderId,
				folderName: input.folderName,
				limit: input.limit ?? 20,
			});
			return {
				connected: true,
				notes,
				note: WISPR_SEARCH_NOTE,
			};
		}),
	};

	const runImport = serverExecute("wispr_import_notes", importNotesInput, async (input) => {
		const noteIds = nonEmptyIds(input.noteIds);
		const folderIds = nonEmptyIds(input.folderIds);
		const result = await resolvedDeps.importWisprFlowNotes({
			...(noteIds.length > 0 ? { noteIds } : {}),
			...(folderIds.length > 0 ? { folderIds } : {}),
			includeTranscript: input.includeTranscript !== false,
			courseId: ctx.courseId ?? undefined,
			chatId: ctx.chatId,
		});
		return {
			imported: result.imported,
			errors: result.errors,
			tip: WISPR_IMPORT_TIP,
		};
	});

	const importNotesTool: AgentTool<typeof importNotesInput> = {
		name: "wispr_import_notes",
		label: "wispr_import_notes",
		description:
			"Import learner-selected Wispr Flow notes or folders as persistent Markdown files in the LearnHarness source folder and attach them to this session. Requires userConfirmed: true AFTER the learner explicitly picks exact noteIds or folderIds.",
		parameters: importNotesInput,
		execute: async (toolCallId, rawInput, signal, onUpdate) => {
			const input = rawInput as Static<typeof importNotesInput>;
			const problems: string[] = [];
			if (input.userConfirmed !== true) {
				problems.push(
					"You must ask the learner to explicitly select which Wispr Flow notes or folders to import (e.g. via ask_user_question with multiSelect: true) before calling wispr_import_notes with userConfirmed: true.",
				);
			}
			const noteIds = nonEmptyIds(input.noteIds);
			const folderIds = nonEmptyIds(input.folderIds);
			if (noteIds.length === 0 && folderIds.length === 0) {
				problems.push(
					"Provide at least one non-empty noteIds or folderIds array explicitly confirmed by the learner.",
				);
			}
			if (problems.length > 0) {
				return invalidInputResult("wispr_import_notes", problems);
			}
			return runImport(toolCallId, input, signal, onUpdate);
		},
	};

	return [listFoldersTool, searchNotesTool, importNotesTool];
}
