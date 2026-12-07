import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { PATHS, mkdirDataDirectory } from "../../config.ts";
import { isPaperId, parseDossier, type Dossier, type PaperEntry, type PaperIndex } from "../core/contracts/paper.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

export function paperId(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex").slice(0, 16); }
export function paperDirectory(id: string): string {
	if (!isPaperId(id)) throw new Error("Invalid paper id");
	return path.join(/* turbopackIgnore: true */ PATHS.data, "papers", id);
}
export function paperPageName(n: number): string {
	if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error("Invalid page number");
	return `pages/p-${String(n).padStart(3, "0")}.png`;
}
export function writePaperFile(id: string, name: string, data: string | Uint8Array): void {
	if (!["paper.pdf", "paper.md", "index.json", "dossier.json"].includes(name) && !/^pages\/p-\d{3,4}\.png$/.test(name)) throw new Error("Invalid paper file");
	const file = path.join(/* turbopackIgnore: true */ paperDirectory(id), name);
	mkdirDataDirectory(path.dirname(file));
	writeFileAtomicSync(file, data);
}
export function readDossier(id: string): Dossier | null {
	try { return parseDossier(JSON.parse(fs.readFileSync(path.join(/* turbopackIgnore: true */ paperDirectory(id), "dossier.json"), "utf8"))); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
export function writeDossier(id: string, dossier: Dossier): void { writePaperFile(id, "dossier.json", JSON.stringify(parseDossier(dossier), null, 2)); }
export function readPaperIndex(id: string): PaperIndex | null {
	try { return JSON.parse(fs.readFileSync(path.join(/* turbopackIgnore: true */ paperDirectory(id), "index.json"), "utf8")) as PaperIndex; }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
export function paperEntry(id: string, dossier: Dossier): PaperEntry { return { id, title: dossier.meta.title, status: dossier.status, pageCount: readPaperIndex(id)?.pageCount ?? 0, builtAt: dossier.builtAt, notices: dossier.notices }; }
export function listPaperIds(): string[] {
	const root = path.join(/* turbopackIgnore: true */ PATHS.data, "papers");
	try { return fs.readdirSync(root).filter(isPaperId); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}
