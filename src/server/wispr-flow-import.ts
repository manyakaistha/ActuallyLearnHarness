import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { COURSE_FILES_DIR, PATHS, assertDataStoreWritable, mkdirDataDirectory } from "../../config.ts";
import { NotesImportError } from "../agent/subagents/extraction.ts";
import { isSensitivePath } from "../agent/tools/fs-shared.ts";
import type { CourseState } from "../core/contracts/courses.ts";
import type {
	WisprImportError,
	WisprImportRequest,
	WisprImportResult,
	WisprImportedSource,
	WisprNoteDetail,
} from "../core/contracts/wispr-flow.ts";
import { applyCourseAction, courseOf } from "../core/courses.ts";
import { ModelsNotConfiguredError, ProviderKeyMissingError } from "../core/settings.ts";
import { emit } from "../core/events.ts";
import { placeImportedSource } from "../core/source-organization.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { extraction } from "./chat-handler.ts";
import { courseFileSourceId } from "./course-sources.ts";
import { sourceDirectory } from "./source-organization.ts";
import { stores } from "./stores.ts";
import { getWisprFlowNoteDetail, searchWisprFlowNotes } from "./wispr-flow-mcp.ts";

export const WISPR_SOURCES_SUBDIR = "sources/wispr-flow";

export class WisprImportInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WisprImportInputError";
	}
}

function slugifySegment(raw: string, fallback: string): string {
	const cleaned = raw
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64)
		.replace(/-+$/g, "");
	return cleaned || fallback;
}

function yamlString(value: string): string {
	return JSON.stringify(value);
}

export function formatWisprNoteMarkdown(detail: WisprNoteDetail, opts: { includeTranscript: boolean }): string {
	const title = detail.title?.trim() || "Untitled Note";
	const importedAt = new Date().toISOString();
	const frontmatter: string[] = [
		"---",
		`title: ${yamlString(title)}`,
		"source: wispr-flow",
		`wispr_note_id: ${yamlString(detail.id)}`,
	];
	if (detail.folderName?.trim()) {
		frontmatter.push(`folder: ${yamlString(detail.folderName.trim())}`);
	}
	if (detail.createdAt?.trim()) {
		frontmatter.push(`created_at: ${yamlString(detail.createdAt.trim())}`);
	}
	frontmatter.push(`imported_at: ${yamlString(importedAt)}`, "---");

	const sections: string[] = [frontmatter.join("\n"), `# ${title}`];

	if (detail.summary?.trim()) {
		sections.push(`## Summary\n\n${detail.summary.trim()}`);
	}
	if (detail.notes?.trim()) {
		sections.push(`## Notes\n\n${detail.notes.trim()}`);
	} else if (detail.rawText?.trim() && !detail.summary?.trim()) {
		sections.push(`## Notes\n\n${detail.rawText.trim()}`);
	}
	if (detail.actionItems && detail.actionItems.length > 0) {
		const items = detail.actionItems.map((item) => item.trim()).filter(Boolean);
		if (items.length > 0) {
			sections.push(`## Action Items\n\n${items.map((item) => `- ${item}`).join("\n")}`);
		}
	}
	if (opts.includeTranscript && detail.transcript?.trim()) {
		sections.push(`## Transcript\n\n${detail.transcript.trim()}`);
	}

	return `${sections.join("\n\n")}\n`;
}

function validateCourseId(rawCourseId: string | undefined): string | undefined {
	if (rawCourseId === undefined) return undefined;
	const courseId = rawCourseId.trim();
	if (!courseId) return undefined;
	if (courseId === "." || courseId === ".." || courseId.includes("/") || courseId.includes("\\") || courseId.includes("\0")) {
		throw new WisprImportInputError("Invalid course ID.");
	}
	const state = stores.courseStore.read();
	if (!state.courses.some((c) => c.id === courseId)) {
		throw new WisprImportInputError("Course not found.");
	}
	return courseId;
}

function validateChatId(rawChatId: string | undefined, courseId?: string): string | undefined {
	if (rawChatId === undefined) return undefined;
	const chatId = rawChatId.trim();
	if (!chatId) return undefined;
	if (chatId === "__proto__" || chatId === "constructor" || chatId === "prototype" || chatId.includes("\0")) {
		throw new WisprImportInputError("Invalid chat ID.");
	}
	if (courseId) {
		const state = stores.courseStore.read();
		const chatCourse = courseOf(state, chatId);
		if (chatCourse !== null && chatCourse !== courseId) {
			throw new WisprImportInputError("Session does not belong to the selected course.");
		}
	}
	return chatId;
}

function ensureManagedCourseFolder(courseId: string): { managedRoot: string; folderId: string } {
	const managedRoot = path.resolve(path.join(/* turbopackIgnore: true */ COURSE_FILES_DIR, courseId));
	mkdirDataDirectory(managedRoot);
	const state = stores.courseStore.read();
	const course = state.courses.find((c) => c.id === courseId);
	if (!course) throw new WisprImportInputError("Course not found.");

	const existing = course.folders.find((f) => path.resolve(f.path) === managedRoot);
	if (existing) {
		return { managedRoot, folderId: existing.id };
	}

	const folderId = `cfld_${randomUUID()}`;
	const next = applyCourseAction(state, { action: "add-folder", id: courseId, path: managedRoot }, {
		id: folderId,
		at: new Date().toISOString(),
	});
	const addedCourse = next.courses.find((c) => c.id === courseId);
	const addedFolder = addedCourse?.folders.find((f) => f.id === folderId);
	if (addedFolder) addedFolder.managed = true;
	stores.courseStore.write(next);
	return { managedRoot, folderId };
}

function attachSessionFile(chatId: string, absPath: string): void {
	const real = fs.realpathSync.native(/* turbopackIgnore: true */ absPath);
	const state = stores.courseStore.read();
	const next = applyCourseAction(state, { action: "attach-session-files", chatId, paths: [real] }, {
		id: "",
		at: new Date().toISOString(),
	});
	stores.courseStore.write(next);
}

function globalSourceId(displayPath: string): string {
	return `src_${createHash("sha256").update(displayPath).digest("hex").slice(0, 12)}`;
}

function isUnreadyExtractionError(error: unknown): boolean {
	return error instanceof ModelsNotConfiguredError
		|| error instanceof ProviderKeyMissingError
		|| (error instanceof NotesImportError && error.outcome !== "aborted");
}

function writeMarkdownFile(absPath: string, markdown: string): boolean {
	assertDataStoreWritable(absPath);
	const parent = path.dirname(/* turbopackIgnore: true */ absPath);
	mkdirDataDirectory(parent);
	const existing = fs.lstatSync(/* turbopackIgnore: true */ absPath, { throwIfNoEntry: false });
	if (existing) {
		if (existing.isSymbolicLink() || !existing.isFile()) {
			throw new Error(`Refusing to overwrite non-regular file: ${absPath}`);
		}
	}
	if (isSensitivePath(absPath)) {
		throw new WisprImportInputError("Target file path is protected.");
	}
	writeFileAtomicSync(absPath, markdown, { mode: 0o644, allowInPlaceFallback: true });
	return Boolean(existing);
}

export async function importWisprFlowNotes(request: WisprImportRequest): Promise<WisprImportResult> {
	const rawNoteIds = [...new Set((request.noteIds ?? []).map((id) => id.trim()).filter(Boolean))];
	const rawFolderIds = [...new Set((request.folderIds ?? []).map((id) => id.trim()).filter(Boolean))];
	if (rawNoteIds.length === 0 && rawFolderIds.length === 0) {
		throw new WisprImportInputError("Select at least one note or folder to import from Wispr Flow.");
	}

	const courseId = validateCourseId(request.courseId);
	const chatId = validateChatId(request.chatId, courseId);
	const includeTranscript = request.includeTranscript !== false;

	const errors: WisprImportError[] = [];
	const selectedIds: string[] = [];
	const seenNoteIds = new Set<string>();
	const fallbackFolderNames = new Map<string, string>();

	for (const folderId of rawFolderIds) {
		try {
			const folderNotes = await searchWisprFlowNotes({ folderId });
			for (const note of folderNotes) {
				if (!seenNoteIds.has(note.id)) {
					seenNoteIds.add(note.id);
					selectedIds.push(note.id);
				}
				if (note.folderName && !fallbackFolderNames.has(note.id)) {
					fallbackFolderNames.set(note.id, note.folderName);
				}
			}
		} catch (error) {
			errors.push({
				folderId,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	for (const noteId of rawNoteIds) {
		if (!seenNoteIds.has(noteId)) {
			seenNoteIds.add(noteId);
			selectedIds.push(noteId);
		}
	}

	const imported: WisprImportedSource[] = [];
	const freshFolder = () => ({ id: `folder_${randomUUID()}`, createdAt: new Date().toISOString() });

	for (const noteId of selectedIds) {
		let detail: WisprNoteDetail;
		try {
			detail = await getWisprFlowNoteDetail(noteId, { includeTranscript });
		} catch (error) {
			errors.push({
				noteId,
				message: error instanceof Error ? error.message : String(error),
			});
			continue;
		}

		if (!detail.folderName && fallbackFolderNames.has(noteId)) {
			detail = { ...detail, folderName: fallbackFolderNames.get(noteId) };
		}

		try {
			const folderName = detail.folderName?.trim() || "General";
			const folderSlug = slugifySegment(folderName, "general");
			const shortHash = createHash("sha256").update(detail.id).digest("hex").slice(0, 8);
			const filename = `${slugifySegment(detail.title || "note", "note")}-${shortHash}.md`;
			const markdown = formatWisprNoteMarkdown(detail, { includeTranscript });
			const includedTranscript = Boolean(includeTranscript && detail.transcript?.trim());
			const importedAt = new Date().toISOString();

			if (courseId) {
				const { managedRoot, folderId } = ensureManagedCourseFolder(courseId);
				const absPath = path.join(/* turbopackIgnore: true */ managedRoot, "wispr-flow", folderSlug, filename);
				const updated = writeMarkdownFile(absPath, markdown);
				const displayPath = path.posix.join(courseId, "wispr-flow", folderSlug, filename);
				const sourceId = courseFileSourceId(absPath);
				const sha256 = createHash("sha256").update(markdown, "utf8").digest("hex");

				if (chatId) {
					attachSessionFile(chatId, absPath);
				}

				let extracted = false;
				try {
					await extraction.importNotes({ sourceId, filePath: displayPath, text: markdown });
					extracted = true;
				} catch (err) {
					if (!isUnreadyExtractionError(err)) throw err;
					stores.graphStore.upsertSource({ id: sourceId, filePath: displayPath, importedAt });
				}

				const latest = stores.courseStore.read();
				const assignMembership = !Object.hasOwn(latest.membership, sourceId);
				const nextState: CourseState = {
					...latest,
					membership: assignMembership ? { ...latest.membership, [sourceId]: courseId } : latest.membership,
					...(extracted
						? {
							folderFiles: {
								...latest.folderFiles,
								[absPath]: {
									courseId,
									folderId,
									sourceId,
									sha256,
									extractedAt: importedAt,
								},
							},
						}
						: {}),
				};
				if (assignMembership || extracted) {
					stores.courseStore.write(nextState);
				}

				const orgState = stores.sourceOrganizationStore.read();
				const nextOrg = placeImportedSource(orgState, sourceId, displayPath, freshFolder);
				if (nextOrg !== orgState) {
					stores.sourceOrganizationStore.write(nextOrg);
				} else {
					emit("sources-changed", {});
				}
				emit("courses-changed", {});

				imported.push({
					noteId: detail.id,
					title: detail.title,
					...(detail.folderName ? { folderName: detail.folderName } : {}),
					filePath: absPath,
					displayPath,
					sourceId,
					includedTranscript,
					updated,
				});
			} else {
				const absPath = path.join(/* turbopackIgnore: true */ PATHS.data, WISPR_SOURCES_SUBDIR, folderSlug, filename);
				const updated = writeMarkdownFile(absPath, markdown);
				const displayPath = path.posix.join("wispr-flow", folderSlug, filename);
				const sourceId = globalSourceId(displayPath);

				if (chatId) {
					attachSessionFile(chatId, absPath);
				}

				try {
					await extraction.importNotes(
						{ filePath: displayPath, text: markdown },
						() => sourceDirectory.registerImport(displayPath),
					);
				} catch (err) {
					if (!isUnreadyExtractionError(err)) throw err;
					sourceDirectory.registerImport(displayPath);
					stores.graphStore.upsertSource({ id: sourceId, filePath: displayPath, importedAt });
				} finally {
					emit("sources-changed", {});
				}

				imported.push({
					noteId: detail.id,
					title: detail.title,
					...(detail.folderName ? { folderName: detail.folderName } : {}),
					filePath: absPath,
					displayPath,
					sourceId,
					includedTranscript,
					updated,
				});
			}
		} catch (error) {
			errors.push({
				noteId: detail.id,
				title: detail.title,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return { imported, errors };
}
