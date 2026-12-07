import fs from "node:fs/promises";
import path from "node:path";
import { MAX_PAPER_BYTES } from "./paper-dossier.ts";
import { PaperInputError } from "./paper-error.ts";
import { paperDirectory, paperPageName, readPaperIndex } from "../store/papers.ts";
import { sourceDirectory, readBoundedJsonBody } from "./source-organization.ts";
import { fileAccessPolicy, expandFolder } from "./file-access.ts";
import { resolvePolicy } from "../agent/tools/file-access.ts";
import { resolveSourcePath } from "../agent/tools/fs-shared.ts";
import { courseStore } from "../store/courses.ts";
import { chatStore } from "../store/chats.ts";
import { resolveCourseScope } from "../core/courses.ts";

export { PaperInputError };
export function parseArxivId(raw: string): string {
	let id = raw.trim();
	if (/^https?:/i.test(id)) {
		let url: URL;
		try { url = new URL(id); } catch { throw new PaperInputError("Invalid arXiv URL"); }
		if (url.protocol !== "https:" || !["arxiv.org", "www.arxiv.org"].includes(url.hostname) || url.port) throw new PaperInputError("Expected an https://arxiv.org URL");
		id = url.pathname.replace(/^\/(abs|pdf)\//, "").replace(/\.pdf$/, "");
	}
	if (!/^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v[1-9]\d*)?$/.test(id)) throw new PaperInputError("Invalid arXiv id");
	return id;
}
export async function fetchArxiv(raw: string): Promise<{ bytes: Uint8Array; arxivId: string }> {
	const arxivId = parseArxivId(raw);
	const response = await fetch(`https://arxiv.org/pdf/${arxivId}`, { redirect: "follow", signal: AbortSignal.timeout(60_000) })
		.catch((error: unknown) => { throw new PaperInputError(`arXiv PDF fetch failed: ${error instanceof Error ? error.message : String(error)}`); });
	if (!response.ok || !response.body) throw new PaperInputError(`arXiv PDF fetch failed (${response.status})`);
	if (Number(response.headers.get("content-length")) > MAX_PAPER_BYTES) { await response.body.cancel(); throw new PaperInputError("Too large. Max 25 MiB."); }
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > MAX_PAPER_BYTES) { await reader.cancel(); throw new PaperInputError("Too large. Max 25 MiB."); }
			chunks.push(value);
		}
	} finally { reader.releaseLock(); }
	return { arxivId, bytes: new Uint8Array(Buffer.concat(chunks)) };
}
export async function paperInput(request: Request): Promise<{ bytes: Uint8Array; arxivId?: string }> {
	const contentType = request.headers.get("content-type") ?? "";
	if (contentType.startsWith("multipart/form-data")) {
		if (Number(request.headers.get("content-length")) > MAX_PAPER_BYTES + 64 * 1024) throw new PaperInputError("Too large. Max 25 MiB.");
		// Bound streamed multipart bodies too (Content-Length is optional/untrusted).
		if (!request.body) throw new PaperInputError("Expected a PDF upload");
		const reader = request.body.getReader();
		const chunks: Uint8Array[] = []; let size = 0;
		try { for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > MAX_PAPER_BYTES + 64 * 1024) { await reader.cancel(); throw new PaperInputError("Too large. Max 25 MiB."); } chunks.push(value); } }
		finally { reader.releaseLock(); }
		const form = await new Request(request.url, { method: "POST", headers: { "content-type": contentType }, body: Buffer.concat(chunks) }).formData();
		const file = form.get("file") ?? form.get("files");
		if (!(file instanceof File)) throw new PaperInputError("Expected a PDF upload in file");
		if (file.size > MAX_PAPER_BYTES) throw new PaperInputError("Too large. Max 25 MiB.");
		return { bytes: new Uint8Array(await file.arrayBuffer()) };
	}
	const raw = await readBoundedJsonBody(request, { makeError: m => new PaperInputError(m), tooLarge: "Paper request too large", missing: "Missing paper request", invalid: "Invalid paper request" });
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PaperInputError("Invalid paper request");
	const b = raw as Record<string, unknown>;
	const arxiv = b.arxivId ?? b.arxiv;
	if (typeof arxiv === "string") return fetchArxiv(arxiv);
	if (typeof b.sourceId !== "string" && typeof b.path !== "string") throw new PaperInputError("Provide sourceId, path, arxivId, or a PDF file upload");
	const sources = sourceDirectory.read().sources;
	const courseState = courseStore.read();
	const folderMatch = typeof b.sourceId === "string"
		? Object.entries(courseState.folderFiles).find(([, rec]) => rec.sourceId === b.sourceId && !rec.excluded && !rec.removalPending)
		: typeof b.path === "string" && Object.hasOwn(courseState.folderFiles, b.path)
			? (() => {
				const rec = courseState.folderFiles[b.path]!;
				return !rec.excluded && !rec.removalPending ? [b.path, rec] as const : undefined;
			})()
			: undefined;
	const source = sources.find(s => s.kind === "notes" && (typeof b.sourceId === "string" ? s.id === b.sourceId : s.filePath === b.path || (folderMatch && s.id === folderMatch[1].sourceId)));
	if (!source?.filePath) throw new PaperInputError("Imported PDF source not found");
	let policy = fileAccessPolicy();
	if (b.chatId !== undefined) {
		if (typeof b.chatId !== "string" || !chatStore.getChat(b.chatId)) throw new PaperInputError("Unknown chat");
		policy = fileAccessPolicy(b.chatId);
	}
	if (b.courseId !== undefined) {
		if (typeof b.courseId !== "string") throw new PaperInputError("Invalid courseId");
		const scope = resolveCourseScope(courseState, b.courseId);
		if (!scope || !scope.sources.has(source.id)) throw new PaperInputError("Source is outside this course");
		policy = { restricted: true, folders: scope.folders.map(f => expandFolder(f.path)) };
	} else if (b.chatId === undefined && folderMatch) {
		const scope = resolveCourseScope(courseState, folderMatch[1].courseId);
		if (!scope || !scope.sources.has(source.id)) throw new PaperInputError("Source is outside this course");
		policy = { restricted: true, folders: scope.folders.map(f => expandFolder(f.path)) };
	}
	const targetPath = folderMatch ? folderMatch[0] : source.filePath;
	// Import keeps no copy of a PDF's bytes, so the original must still be there.
	let handle: Awaited<ReturnType<typeof fs.open>>;
	try { handle = await fs.open(resolveSourcePath(targetPath, resolvePolicy(policy)), "r"); }
	catch (error) { throw new PaperInputError(`The original PDF is not available (${error instanceof Error ? error.message : String(error)}). Upload the file instead.`); }
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_PAPER_BYTES) throw new PaperInputError("Expected a PDF file of at most 25 MiB");
		// Bound the read even if a source grows after stat.
		const buffer = Buffer.alloc(Math.min(stat.size + 1, MAX_PAPER_BYTES + 1));
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		if (bytesRead > MAX_PAPER_BYTES) throw new PaperInputError("Too large. Max 25 MiB.");
		return { bytes: new Uint8Array(buffer.subarray(0, bytesRead)) };
	} finally { await handle.close(); }
}
export async function paperPage(id: string, n: number): Promise<Uint8Array | null> {
	const dirPath = paperDirectory(id);
	const pageName = paperPageName(n);
	const index = readPaperIndex(id);
	if (!index || n > index.pageCount) return null;
	try {
		const dir = await fs.realpath(/* turbopackIgnore: true */ dirPath);
		const file = await fs.realpath(/* turbopackIgnore: true */ path.join(dir, pageName));
		const relative = path.relative(dir, file);
		if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
			throw new Error("Paper file escapes the dossier directory");
		}
		const stat = await fs.stat(file);
		if (!stat.isFile()) throw new Error("Paper file is not a regular file");
		return new Uint8Array(await fs.readFile(file));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}
