import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Type } from "typebox";
import { piEngineForSpec } from "../agent/models.ts";
import { resolveRoleSpec } from "../core/settings-resolution.ts";
import { ROLE_SLOT } from "../core/settings.ts";
import { stores } from "./stores.ts";
import { refreshConnectionCatalog } from "./model-catalog.ts";
import { PATHS } from "../../config.ts";
import { convertPdf } from "../agent/subagents/pdf-ops.ts";
import { joinPages, type PdfPage } from "../agent/subagents/pdf-markdown.ts";
import { getHeadless } from "../agent/subagents/headless.ts";
import { runPdfReaderAgent } from "../agent/subagents/pdf-reader.ts";
import { resolvePolicy } from "../agent/tools/file-access.ts";
import { skeletonSchema, methodSchema, evidenceSchema, type Dossier, type PaperIndex, type PaperEntry } from "../core/contracts/paper.ts";
import { emit } from "../core/events.ts";
import { beginDataActivity } from "../store/data-write-gate.ts";
import { paperId, paperDirectory, paperPageName, writePaperFile, readDossier, writeDossier, paperEntry } from "../store/papers.ts";

export const MAX_PAPER_BYTES = 25 * 1024 * 1024;
export const MAX_PAPER_PAGES = 1000;
export type DossierPass = "skeleton" | "method" | "evidence";
const schemas = { skeleton: skeletonSchema, method: methodSchema, evidence: evidenceSchema };
export interface PaperBuildOptions {
	rebuild?: boolean;
	arxivId?: string;
	/** Test seam substitutes only the agent; conversion, rendering and storage stay real. */
	runPass?: (pass: DossierPass, pdfPath: string, index: PaperIndex) => Promise<unknown>;
}
export interface PaperActivity { paperId: string; phase: string; startedAt: number }
const globals = globalThis as typeof globalThis & { __lhPaperBuilds?: Map<string, { promise: Promise<Dossier>; activity: PaperActivity }> };
const builds = () => globals.__lhPaperBuilds ??= new Map();
export function paperActivities(): PaperActivity[] { return [...builds().values()].map(b => ({ ...b.activity })); }

export function buildPaperIndex(pages: readonly PdfPage[]): PaperIndex {
	const index: PaperIndex = { pageCount: pages.length, outline: [], references: [], imageOnlyPages: pages.filter(p => p.kind === "image-only").map(p => p.number) };
	const refs = new Map<string, PaperIndex["references"][number]>();
	for (const p of pages) {
		if (p.kind !== "text") continue;
		for (const line of p.markdown.split("\n")) {
			const heading = /^(#{1,6})\s+(.+)$/.exec(line);
			if (heading) index.outline.push({ heading: heading[2]!, level: heading[1]!.length, page: p.number });
			else {
				const numbered = /^(\d+(?:\.\d+)*)(?:\.)?\s+([A-Z][^.!?]{2,100})$/.exec(line.trim());
				if (numbered) index.outline.push({ heading: line.trim(), level: Math.min(6, numbered[1]!.split(".").length), page: p.number });
				else if (/^(Abstract|References|Appendix)$/i.test(line.trim())) index.outline.push({ heading: line.trim(), level: 1, page: p.number });
			}
		}
		const pattern = /\b(Figure|Fig\.|Table|Eq\.|Equation|Algorithm)\s*\(?([1-9]\d*(?:\.\d+)?|[A-Z]\d+)\)?\b/gi;
		for (const m of p.markdown.matchAll(pattern)) {
			const name = m[1]!.toLowerCase();
			const kind = name.startsWith("fig") ? "figure" : name === "table" ? "table" : name.startsWith("eq") ? "equation" : "algorithm";
			const number = m[2]!;
			const lineStart = p.markdown.lastIndexOf("\n", m.index) + 1;
			const before = p.markdown.slice(lineStart, m.index).replace(/[#*\s]/g, "");
			const caption = p.markdown.slice(m.index, m.index + 1200).split(/\n\s*\n/)[0]!.trim();
			const key = `${kind}:${number}`;
			// Prefer a caption at the start of a paragraph to an in-prose reference.
			if (!refs.has(key) || before === "") refs.set(key, { kind, number, label: `${kind === "equation" ? "Equation" : kind[0]!.toUpperCase() + kind.slice(1)} ${number}`, page: p.number, caption });
		}
		// Display equations are commonly numbered only as "(1)".
		for (const m of p.markdown.matchAll(/(?:^|\n)[^\n]*?\(([1-9]\d*)\)\s*(?=\n|$)/g)) {
			const line = m[0].trim();
			const context = p.markdown.slice(Math.max(0, m.index! - 400), m.index! + m[0].length);
			if (!/[=∈∑√∏]|softmax/.test(context) || line.length > 300) continue;
			const number = m[1]!;
			const key = `equation:${number}`;
			if (!refs.has(key)) refs.set(key, { kind: "equation", number, label: `Equation ${number}`, page: p.number, caption: line });
		}
	}
	index.references = [...refs.values()].sort((a, b) => a.page - b.page || a.label.localeCompare(b.label, undefined, { numeric: true }));
	return index;
}

function normalise(text: string): string { return text.normalize("NFKC").replace(/[−–]/g, "-").replace(/(\p{L})-\s*\n\s*(\p{L})/gu, "$1$2").replace(/\u00ad/g, ""); }
function numbers(text: string): string[] { return normalise(text).match(/(?<![\p{L}\d])[-−]?\d+(?:[.,]\d+)*(?:\s*%|e[-+]?\d+)?/gu)?.map(n => n.replace(/\s/g, "")) ?? []; }
export function lintDossier(dossier: Dossier, index: PaperIndex, markdown: string): string[] {
	const notices: string[] = [];
	const items = [...dossier.claims, ...dossier.components, ...dossier.equations, ...dossier.figures, ...dossier.experiments, ...dossier.ablations, ...dossier.limitations, ...dossier.prerequisites, ...dossier.glossary, dossier.problem];
	for (const item of items) if (!Number.isInteger(item.page) || item.page < 1 || item.page > index.pageCount) notices.push(`Invalid page ${item.page} on ${"id" in item ? item.id : "glossary/problem"}`);
	for (const ref of index.references) {
		if (ref.kind === "algorithm") continue;
		const found = ref.kind === "equation" ? dossier.equations.some(q => q.label?.match(/\d+(?:\.\d+)?/)?.[0] === ref.number || q.id === `Q${ref.number}`) : dossier.figures.some(f => f.id === `${ref.kind === "figure" ? "F" : "T"}${ref.number}` || f.label.toLowerCase() === ref.label.toLowerCase());
		if (!found) notices.push(`Missing ${ref.label} (p. ${ref.page})`);
	}
	for (const eq of dossier.equations) if (!eq.symbols.length) notices.push(`Missing symbol table for ${eq.id} (p. ${eq.page})`);
	for (const fig of dossier.figures) if (fig.image !== paperPageName(Math.min(1000, Math.max(1, fig.page)))) notices.push(`Page image mismatch for ${fig.id}`);
	const source = new Set(numbers(markdown));
	for (const item of [...dossier.claims, ...dossier.experiments]) {
		const text = "text" in item ? item.text : item.headlineNumbers;
		for (const n of new Set(numbers(text))) {
			if (!source.has(n)) notices.push(`Unverified number ${n} in ${item.id} (p. ${item.page})`);
		}
	}
	const ids = new Set(items.flatMap(i => "id" in i ? [i.id] : []));
	for (const c of dossier.claims) for (const e of c.evidence) if (!ids.has(e)) notices.push(`Unknown evidence ${e} in ${c.id}`);
	for (const m of dossier.components) for (const q of m.equations) if (!ids.has(q)) notices.push(`Unknown equation ${q} in ${m.id}`);
	for (const e of dossier.experiments) for (const c of e.supports) if (!ids.has(c)) notices.push(`Unknown claim ${c} in ${e.id}`);
	if (!dossier.claims.length || !dossier.components.length) notices.push("Incomplete model output: no claims or method components");
	return [...new Set(notices)];
}

function emptyDossier(arxivId?: string): Dossier {
	return { meta: { title: "Paper", authors: [], year: null, venue: "", ...(arxivId ? { arxivId } : {}) }, problem: { gap: "Pending extraction", priorApproaches: [], whyTheyFail: "Pending extraction", page: 1 }, insight: "Pending extraction", claims: [], components: [], equations: [], figures: [], experiments: [], ablations: [], limitations: [], prerequisites: [], glossary: [], status: "building", notices: [], builtAt: new Date().toISOString() };
}

async function modelPass(pass: DossierPass, pdfPath: string, index: PaperIndex, activity: (line: string) => void): Promise<z.infer<(typeof schemas)[DossierPass]>> {
	const schema = schemas[pass];
	const prompt = fs.readFileSync(path.join(PATHS.root, "src/agent/prompts/paper-dossier", `${pass}.md`), "utf8");
	const spec = resolveRoleSpec("pdfReader", stores.settingsStore.readSettings());
	if (!spec) throw new Error("No model configured for pdfReader; configure the vision model slot.");
	await refreshConnectionCatalog(spec.provider);
	const engine = piEngineForSpec(spec, true, undefined, () => stores.settingsStore.readSettings()?.models?.[ROLE_SLOT.pdfReader]?.cacheRetention);
	const resize = engine.model.inputLimits?.images?.resize;
	const result = await runPdfReaderAgent({ path: pdfPath, question: `${prompt}\n\nDeterministic index: ${JSON.stringify(index)}\n\nReturn the entire requested schema through submit_dossier. Unknown optional metadata can be omitted. Arrays may only be empty if the paper has no corresponding items.` }, {
		engine,
		abortSignal: AbortSignal.timeout(10 * 60_000),
		imageResize: { maxWidth: Math.min(1600, resize?.maxWidth ?? 1600), maxHeight: Math.min(1600, resize?.maxHeight ?? 1600), maxBytes: Math.min(180_000, resize?.maxBytes ?? 180_000), jpegQuality: resize?.jpegQuality ?? 85 },
		sourcePolicy: resolvePolicy({ restricted: true, folders: [], files: [fs.realpathSync(pdfPath)] }),
		maxIterations: 36,
		onActivity: line => activity(`${pass}: ${line}`),
		submit: {
			parameters: Type.Unsafe(z.toJSONSchema(schema)),
			validate(raw, rendered) {
				const parsed = schema.parse(raw);
				if ("equations" in parsed) for (const q of parsed.equations) {
					if (!rendered.has(q.page)) throw new Error(`View equation page ${q.page} with pdf_render BEFORE submitting ${q.id}.`);
					if (!q.symbols.length) throw new Error(`Provide the symbol table for ${q.id}.`);
				}
				return parsed;
			},
		},
	});
	if (result.brief.startsWith("PDF failed:")) throw new Error(result.brief);
	return schema.parse(JSON.parse(result.brief));
}

async function build(id: string, bytes: Uint8Array, opts: PaperBuildOptions, activity: (line: string) => void): Promise<Dossier> {
	let dossier = emptyDossier(opts.arxivId);
	writeDossier(id, dossier);
	try {
		activity("Converting PDF");
		writePaperFile(id, "paper.pdf", bytes);
		const converted = await convertPdf(new Uint8Array(bytes), MAX_PAPER_PAGES);
		if (converted.kind !== "converted") throw new Error(converted.kind === "too-long" ? "Too long. Max 1,000 pages." : "Could not open this PDF.");
		const markdown = joinPages(converted.pages);
		writePaperFile(id, "paper.md", markdown);
		const index = buildPaperIndex(converted.pages);
		writePaperFile(id, "index.json", JSON.stringify(index, null, 2));
		if (!markdown.trim()) throw new Error("OCR not supported (v1)");
		if (index.imageOnlyPages.length) dossier.notices.push(`OCR not supported (v1): image-only pages ${index.imageOnlyPages.join(", ")}`);
		const renderer = getHeadless();
		for (let n = 1; n <= index.pageCount; n++) {
			activity(`Rendering page ${n}/${index.pageCount}`);
			let fitLongSide = 1600;
			let png: Buffer | undefined;
			while (fitLongSide >= 400) {
				const images = await renderer.renderPdfPages(path.join(paperDirectory(id), "paper.pdf"), [n], { fitLongSide, dpi: 200 });
				png = images[0]?.png;
				if (png && png.length < 1024 * 1024) break;
				fitLongSide = Math.floor(fitLongSide * 0.8);
			}
			if (!png || png.length >= 1024 * 1024) throw new Error(`Page ${n} cannot fit the image byte limit`);
			writePaperFile(id, paperPageName(n), png);
		}
		activity("Reading skeleton, method and evidence");
		const passes: DossierPass[] = ["skeleton", "method", "evidence"];
		const results = await Promise.allSettled(passes.map(pass => opts.runPass ? opts.runPass(pass, path.join(paperDirectory(id), "paper.pdf"), index).then(v => schemas[pass].parse(v)) : modelPass(pass, path.join(paperDirectory(id), "paper.pdf"), index, activity)));
		let successes = 0;
		for (const [i, result] of results.entries()) {
			if (result.status === "fulfilled") { dossier = { ...dossier, ...result.value }; successes++; }
			else dossier.notices.push(`${passes[i]} pass failed: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
		}
		if (opts.arxivId) dossier.meta.arxivId = opts.arxivId;
		activity("Checking citations, captions, equations and numbers");
		dossier.notices.push(...lintDossier(dossier, index, markdown));
		dossier.status = !successes ? "failed" : dossier.notices.length ? "partial" : "ready";
	} catch (error) {
		dossier.status = "failed";
		dossier.notices.push(error instanceof Error ? error.message : String(error));
	}
	dossier.builtAt = new Date().toISOString();
	writeDossier(id, dossier);
	activity(dossier.status);
	return dossier;
}

/** Returns immediately; callers poll the durable dossier, or await completion in tests. */
export function addPaper(bytes: Uint8Array, opts: PaperBuildOptions = {}): { paper: PaperEntry; completion: Promise<Dossier>; reused: boolean } {
	if (bytes.length > MAX_PAPER_BYTES) throw new Error("Too large. Max 25 MiB.");
	if (!Buffer.from(bytes.subarray(0, 5)).equals(Buffer.from("%PDF-"))) throw new Error("Expected a PDF file");
	const id = paperId(bytes);
	const existing = readDossier(id);
	const active = builds().get(id);
	if (active) return { paper: paperEntry(id, existing!), completion: active.promise, reused: true };
	if (existing && !opts.rebuild && existing.status !== "building") return { paper: paperEntry(id, existing), completion: Promise.resolve(existing), reused: true };
	const release = beginDataActivity();
	const activity = { paperId: id, phase: "Starting", startedAt: Date.now() };
	const report = (phase: string) => { activity.phase = phase; emit("papers-changed", { paperId: id, phase }); emit("activity-changed", {}); };
	const promise = build(id, new Uint8Array(bytes), opts, report).finally(() => { builds().delete(id); release(); emit("activity-changed", {}); });
	builds().set(id, { promise, activity });
	// Persisted build errors are handled above; surface disk failures without unhandled rejections.
	void promise.catch(error => console.error("[paper-dossier] persistence failed", error));
	return { paper: paperEntry(id, readDossier(id)!), completion: promise, reused: false };
}
