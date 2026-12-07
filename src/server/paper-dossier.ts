import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Type } from "typebox";
import { piEngineForSpec, type PiEngine } from "../agent/models.ts";
import { resolveRoleSpec } from "../core/settings-resolution.ts";
import { ROLE_SLOT } from "../core/settings.ts";
import { stores } from "./stores.ts";
import { refreshConnectionCatalog } from "./model-catalog.ts";
import { PATHS } from "../../config.ts";
import { convertPdf } from "../agent/subagents/pdf-ops.ts";
import { joinPages } from "../agent/subagents/pdf-markdown.ts";
import { getHeadless } from "../agent/subagents/headless.ts";
import { runPdfReaderAgent } from "../agent/subagents/pdf-reader.ts";
import { resolvePolicy } from "../agent/tools/file-access.ts";
import { skeletonPassSchema, methodPassSchema, evidencePassSchema, type Dossier, type PaperIndex, type PaperEntry, type SkeletonPass, type MethodPass, type EvidencePass } from "../core/contracts/paper.ts";
import { emit } from "../core/events.ts";
import { beginDataActivity } from "../store/data-write-gate.ts";
import { paperId, paperDirectory, paperPageName, writePaperFile, readDossier, writeDossier, paperEntry, listPaperIds } from "../store/papers.ts";
import { buildPaperIndex, checkContext, checkSkeleton, checkMethod, checkEvidence, duplicateIds, lintDossier, repeatedResults, type CheckContext, type DossierPass } from "./paper-checks.ts";
import { PaperInputError } from "./paper-error.ts";

export { buildPaperIndex, lintDossier, type DossierPass };

export const MAX_PAPER_BYTES = 25 * 1024 * 1024;
export const MAX_PAPER_PAGES = 1000;
const schemas = { skeleton: skeletonPassSchema, method: methodPassSchema, evidence: evidencePassSchema };
interface PassOutput { skeleton: SkeletonPass; method: MethodPass; evidence: EvidencePass }
/** A model gets this many chances to fix what the checks found; after that its
 *  answer is kept and the remaining problems surface as dossier notices. */
const SOFT_REJECTIONS = 2;
const PASS_TIMEOUT_MS = 15 * 60_000;
export interface PaperBuildOptions {
	rebuild?: boolean;
	arxivId?: string;
	/** Test seam substitutes the whole agent; conversion, rendering and storage stay real. */
	runPass?: (pass: DossierPass, pdfPath: string, index: PaperIndex) => Promise<unknown>;
	/** Test seam substitutes only the model; the reader loop and validation stay real. */
	engine?: PiEngine;
	/** Test seam: how long the reader waits before resending a failed request. */
	retryDelaysMs?: readonly number[];
}
export interface PaperActivity { paperId: string; phase: string; startedAt: number }
const globals = globalThis as typeof globalThis & { __lhPaperBuilds?: Map<string, { promise: Promise<Dossier>; activity: PaperActivity }> };
const builds = () => globals.__lhPaperBuilds ??= new Map();
export function paperActivities(): PaperActivity[] { return [...builds().values()].map(b => ({ ...b.activity })); }

/** The dossier as readers should see it: a "building" record that no process is
 *  building (quit or crash mid-build) is a failed one. */
export function readPaper(id: string): Dossier | null {
	const dossier = readDossier(id);
	if (!dossier || dossier.status !== "building" || builds().has(id)) return dossier;
	return { ...dossier, status: "failed", notices: [...dossier.notices, "The build was interrupted. Add the paper again to rebuild it."] };
}
export function listPapers(): PaperEntry[] {
	return listPaperIds().flatMap(id => {
		// One damaged record must not hide every other paper.
		try { const d = readPaper(id); return d ? [paperEntry(id, d)] : []; }
		catch (error) { console.error(`[paper-dossier] unreadable dossier ${id}`, error); return []; }
	}).sort((a, b) => b.builtAt.localeCompare(a.builtAt));
}

function emptyDossier(arxivId?: string): Dossier {
	return { meta: { title: arxivId ? `arXiv ${arxivId}` : "Paper", authors: [], year: null, venue: "", ...(arxivId ? { arxivId } : {}) }, problem: { gap: "Pending extraction", priorApproaches: [], whyTheyFail: "Pending extraction", page: 1 }, insight: "Pending extraction", claims: [], components: [], equations: [], figures: [], experiments: [], ablations: [], limitations: [], prerequisites: [], glossary: [], status: "building", notices: [], builtAt: new Date().toISOString() };
}

function passItems(pass: DossierPass, part: PassOutput[DossierPass]): { id: string }[][] {
	if (pass === "skeleton") { const p = part as SkeletonPass; return [p.claims, p.prerequisites, p.figures]; }
	if (pass === "method") { const p = part as MethodPass; return [p.components, p.equations]; }
	const p = part as EvidencePass;
	return [p.experiments, p.ablations, p.limitations];
}
/** Schema plus the one defect no dossier can be stored with. */
function parsePass<P extends DossierPass>(pass: P, raw: unknown): PassOutput[P] {
	const part = schemas[pass].parse(raw) as PassOutput[P];
	const duplicates = duplicateIds(passItems(pass, part).flat());
	if (duplicates.length) throw new Error(duplicates.join("; "));
	return part;
}
function passProblems(pass: DossierPass, part: PassOutput[DossierPass], claims: SkeletonPass["claims"], ctx: CheckContext): string[] {
	if (pass === "skeleton") return checkSkeleton(part as SkeletonPass, ctx);
	if (pass === "method") return checkMethod(part as MethodPass, ctx);
	return checkEvidence(part as EvidencePass, new Set(claims.map(c => c.id)), ctx);
}

interface PassContext {
	pdfPath: string;
	ctx: CheckContext;
	claims: SkeletonPass["claims"];
	engine?: PiEngine;
	retryDelaysMs?: readonly number[];
	activity: (line: string) => void;
}

async function modelPass<P extends DossierPass>(pass: P, input: PassContext): Promise<PassOutput[P]> {
	const prompt = fs.readFileSync(path.join(/* turbopackIgnore: true */ PATHS.root, "src/agent/prompts/paper-dossier", `${pass}.md`), "utf8");
	let engine = input.engine;
	if (!engine) {
		const spec = resolveRoleSpec("pdfReader", stores.settingsStore.readSettings());
		if (!spec) throw new Error("No model configured for reading PDFs. Choose a Vision model in Settings, then rebuild.");
		await refreshConnectionCatalog(spec.provider);
		engine = piEngineForSpec(spec, true, undefined, () => stores.settingsStore.readSettings()?.models?.[ROLE_SLOT.pdfReader]?.cacheRetention);
	}
	const resize = engine.model.inputLimits?.images?.resize;
	const claims = pass === "evidence"
		? `\n\nClaims already extracted from this paper (use exactly these ids): ${JSON.stringify(input.claims.map(({ id, kind, text, page }) => ({ id, kind, text, page })))}`
		: "";
	let rejections = 0;
	let reread = false;
	const result = await runPdfReaderAgent({ path: input.pdfPath, question: `${prompt}${claims}\n\nDeterministic index of the text layer: ${JSON.stringify(input.ctx.index)}\n\nReturn the entire requested schema through submit_dossier. Unknown optional fields can be omitted. Arrays may only be empty if the paper has no corresponding items.` }, {
		engine,
		abortSignal: AbortSignal.timeout(PASS_TIMEOUT_MS),
		// Every rendered page stays in the request history, so keep each small.
		imageResize: { maxWidth: Math.min(1600, resize?.maxWidth ?? 1600), maxHeight: Math.min(1600, resize?.maxHeight ?? 1600), maxBytes: Math.min(180_000, resize?.maxBytes ?? 180_000), jpegQuality: resize?.jpegQuality ?? 85 },
		sourcePolicy: resolvePolicy({ restricted: true, folders: [], files: [fs.realpathSync(input.pdfPath)] }),
		maxIterations: 48,
		retryDelaysMs: input.retryDelaysMs,
		onActivity: line => input.activity(`${pass}: ${line}`),
		submit: {
			parameters: Type.Unsafe(z.toJSONSchema(schemas[pass])),
			validate(raw, rendered) {
				const part = parsePass(pass, raw);
				if (pass === "method") for (const q of (part as MethodPass).equations) {
					if (!rendered.has(q.page)) throw new Error(`View equation page ${q.page} with pdf_render BEFORE submitting ${q.id}.`);
					if (!q.symbols.length) throw new Error(`Provide the symbol table for ${q.id}.`);
				}
				// Extracted tables lose their columns, so a result can silently move
				// to another row: table numbers have to be read from the page image.
				const tablePages = new Set<number>();
				if (pass === "evidence") {
					const { experiments, ablations } = part as EvidencePass;
					for (const item of [...experiments, ...ablations]) {
						const table = input.ctx.index.references.find(r => r.kind === "table" && r.captioned && r.page === item.page);
						if (!table) continue;
						if (!rendered.has(item.page)) throw new Error(`View page ${item.page} (${table.label}) with pdf_render BEFORE submitting ${item.id}, then check every number against its own row and column.`);
						tablePages.add(item.page);
					}
				}
				const problems = passProblems(pass, part, input.claims, input.ctx);
				if (problems.length && rejections++ < SOFT_REJECTIONS) {
					input.activity(`${pass}: checks rejected the submission (${problems.length})`);
					throw new Error(`Checks against the PDF text layer found problems. Verify against the pages, fix them and resubmit the whole answer:\n- ${problems.slice(0, 40).join("\n- ")}`);
				}
				// No text check can tell which column a value sits in, so a table
				// answer is always read back against the page once.
				if (tablePages.size && !reread) {
					reread = true;
					input.activity(`${pass}: re-checking table rows`);
					const repeats = repeatedResults((part as EvidencePass).ablations);
					throw new Error(`Not accepted yet. Look again at the table image(s) on page ${[...tablePages].join(", ")} and check every row you quoted, one at a time: which cells does that row actually print? A blank cell keeps the base row's value, and each result belongs to exactly one row. Delete any row you cannot see in the table, correct the settings and numbers, then resubmit the whole answer.${repeats.length ? `\nThese quote identical results; confirm each is really printed on its own row: ${repeats.join("; ")}` : ""}`);
				}
				return part;
			},
		},
	});
	if (result.brief.startsWith("PDF failed:")) throw new Error(result.brief);
	return parsePass(pass, JSON.parse(result.brief));
}

async function runPass<P extends DossierPass>(pass: P, input: PassContext, opts: PaperBuildOptions): Promise<PassOutput[P]> {
	if (opts.runPass) return parsePass(pass, await opts.runPass(pass, input.pdfPath, input.ctx.index));
	return modelPass(pass, input);
}

/** Claim evidence is the union of what the evidence pass linked and what each
 *  experiment says it supports; both were written with the claim list in hand. */
function linkClaims(claims: SkeletonPass["claims"], evidence: EvidencePass | undefined): Dossier["claims"] {
	return claims.map(claim => {
		const linked = [
			...(evidence?.claimEvidence.filter(l => l.claim === claim.id).flatMap(l => l.evidence) ?? []),
			...(evidence?.experiments.filter(e => e.supports.includes(claim.id)).map(e => e.id) ?? []),
		];
		return { ...claim, evidence: [...new Set(linked)] };
	});
}

async function renderPages(id: string, pageCount: number, activity: (line: string) => void): Promise<void> {
	const renderer = getHeadless();
	for (let n = 1; n <= pageCount; n++) {
		activity(`Rendering page ${n}/${pageCount}`);
		let png: Buffer | undefined;
		for (let fitLongSide = 1600; fitLongSide >= 400; fitLongSide = Math.floor(fitLongSide * 0.8)) {
			png = (await renderer.renderPdfPages(path.join(paperDirectory(id), "paper.pdf"), [n], { fitLongSide, dpi: 200 }))[0]?.png;
			if (png && png.length < 1024 * 1024) break;
		}
		if (!png || png.length >= 1024 * 1024) throw new Error(`Page ${n} cannot fit the image byte limit`);
		writePaperFile(id, paperPageName(n), png);
	}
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
		await renderPages(id, index.pageCount, activity);

		const input: PassContext = { pdfPath: path.join(paperDirectory(id), "paper.pdf"), ctx: checkContext(index, markdown), claims: [], engine: opts.engine, retryDelaysMs: opts.retryDelaysMs, activity };
		const ran = new Set<DossierPass>();
		const failed = (pass: DossierPass, reason: unknown) => { dossier.notices.push(`${pass} pass failed: ${reason instanceof Error ? reason.message : String(reason)}`); };
		const withImages = (figures: SkeletonPass["figures"]) => figures.map(f => ({ ...f, image: paperPageName(Math.min(f.page, index.pageCount)) }));

		// The skeleton runs first: the evidence pass links to its claim ids.
		activity("Reading the paper's problem, claims and figures");
		try {
			const skeleton = await runPass("skeleton", input, opts);
			ran.add("skeleton");
			input.claims = skeleton.claims;
			dossier = { ...dossier, ...skeleton, claims: linkClaims(skeleton.claims, undefined), figures: withImages(skeleton.figures) };
			// Readable while still building: probing needs only the prerequisites.
			writeDossier(id, dossier);
		} catch (error) { failed("skeleton", error); }

		activity("Reading method and evidence");
		const [method, evidence] = await Promise.allSettled([runPass("method", input, opts), runPass("evidence", input, opts)]);
		if (method.status === "fulfilled") { ran.add("method"); dossier = { ...dossier, ...method.value }; }
		else failed("method", method.reason);
		if (evidence.status === "fulfilled") {
			ran.add("evidence");
			const { claimEvidence: _links, ...found } = evidence.value;
			dossier = { ...dossier, ...found, claims: linkClaims(input.claims, evidence.value) };
		} else failed("evidence", evidence.reason);

		if (opts.arxivId) dossier.meta = { ...dossier.meta, arxivId: opts.arxivId };
		activity("Checking citations, captions, equations and numbers");
		dossier.notices.push(...lintDossier(dossier, index, markdown, ran));
		dossier.status = !ran.size ? "failed" : dossier.notices.length ? "partial" : "ready";
	} catch (error) {
		dossier.status = "failed";
		dossier.notices.push(error instanceof Error ? error.message : String(error));
	}
	dossier.builtAt = new Date().toISOString();
	writeDossier(id, dossier);
	activity(dossier.status);
	return dossier;
}

/** Returns immediately; callers poll the durable dossier, or await completion in tests.
 *  The same bytes reuse a ready or partial dossier; failed ones are built again. */
export function addPaper(bytes: Uint8Array, opts: PaperBuildOptions = {}): { paper: PaperEntry; completion: Promise<Dossier>; reused: boolean } {
	if (bytes.length > MAX_PAPER_BYTES) throw new PaperInputError("Too large. Max 25 MiB.");
	if (!Buffer.from(bytes.subarray(0, 5)).equals(Buffer.from("%PDF-"))) throw new PaperInputError("Expected a PDF file");
	const id = paperId(bytes);
	const existing = readDossier(id);
	const active = builds().get(id);
	if (active) return { paper: paperEntry(id, existing!), completion: active.promise, reused: true };
	if (!opts.rebuild && (existing?.status === "ready" || existing?.status === "partial")) return { paper: paperEntry(id, existing), completion: Promise.resolve(existing), reused: true };
	const release = beginDataActivity();
	const activity = { paperId: id, phase: "Starting", startedAt: Date.now() };
	const report = (phase: string) => { activity.phase = phase; emit("papers-changed", { paperId: id, phase }); emit("activity-changed", {}); };
	// Registered before the first report so no reader sees an unowned "building".
	const entry = { activity } as { promise: Promise<Dossier>; activity: PaperActivity };
	builds().set(id, entry);
	const settle = () => { builds().delete(id); release(); };
	entry.promise = build(id, new Uint8Array(bytes), opts, report).finally(() => { settle(); emit("papers-changed", { paperId: id }); emit("activity-changed", {}); });
	// Persisted build errors are handled above; surface disk failures without unhandled rejections.
	void entry.promise.catch(error => console.error("[paper-dossier] persistence failed", error));
	return { paper: paperEntry(id, readDossier(id)!), completion: entry.promise, reused: false };
}
