import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-test-"));
process.env.LH_DATA_DIR = root;
delete process.env.LH_DATA_CONFIG_FILE;
const { addPaper, buildPaperIndex, lintDossier, MAX_PAPER_BYTES } = await import("../src/server/paper-dossier.ts");
const { readDossier, paperDirectory, readPaperIndex } = await import("../src/store/papers.ts");
const { parseDossier } = await import("../src/core/contracts/paper.ts");
const { GET: getDossier } = await import("../app/api/papers/[id]/route.ts");
const { GET: getPage } = await import("../app/api/papers/[id]/pages/[n]/route.ts");
const { POST, GET: list } = await import("../app/api/papers/route.ts");
const { parseArxivId } = await import("../src/server/papers.ts");
const { beginDataMigration } = await import("../src/store/data-write-gate.ts");
const { MANAGED_ITEMS } = await import("../electron/data-location.cjs");
after(() => fs.rmSync(root, { recursive: true }));
const passes = {
	skeleton: { meta: { title: "Tiny Paper", authors: ["A. Author"], year: 2026, venue: "Test" }, problem: { gap: "Test gap", priorApproaches: ["Baseline"], whyTheyFail: "Weak baseline", page: 1 }, insight: "A better model", claims: [{ id: "C1", text: "Accuracy is 95%.", kind: "main", evidence: ["E1"], page: 1 }], prerequisites: [{ id: "P1", concept: "Accuracy", whyNeeded: "Metric", depth: "Basic", page: 1 }], figures: [{ id: "F1", label: "Figure 1", caption: "Figure 1: Model.", page: 1, image: "pages/p-001.png", showsWhat: "Model", howToRead: "Follow arrows" }], glossary: [{ term: "Accuracy", meaning: "Correct fraction", page: 1 }] },
	method: { components: [{ id: "M1", name: "Model", does: "Predicts", inputs: "Data", outputs: "Labels", whyNeeded: "Learn patterns", alternatives: ["Baseline"], equations: ["Q1"], page: 1 }], equations: [{ id: "Q1", label: "Equation 1", latex: "y=x", role: "Identity", symbols: [{ sym: "x", meaning: "Input" }, { sym: "y", meaning: "Output" }], page: 1, confidence: "high" }] },
	evidence: { experiments: [{ id: "E1", setup: "Test data", baselines: ["Baseline"], metric: "Accuracy", headlineNumbers: "95%", supports: ["C1"], page: 1 }], ablations: [], limitations: [{ id: "L1", text: "Only test data", stated: true, page: 1 }] },
};
const fixture = tinyPdf([{ runs: [
	{ text: "Tiny Paper", x: 72, y: 740, size: 20 },
	{ text: "1 Introduction", x: 72, y: 700, size: 14 },
	{ text: "Accuracy is 95%. The model is y=x.", x: 72, y: 670 },
	{ text: "Figure 1: Model.", x: 72, y: 630 },
	{ text: "Equation 1: y=x", x: 72, y: 600 },
] }]);
const complete = () => parseDossier({ ...passes.skeleton, ...passes.method, ...passes.evidence, status: "ready", notices: [], builtAt: new Date().toISOString() });

test("deterministic conversion, bounded PNG persistence, structured passes, cache and HTTP reads", async () => {
	const called: string[] = [];
	const job = addPaper(fixture, { runPass: async pass => { called.push(pass); return passes[pass]; } });
	assert.equal(job.paper.status, "building");
	assert.throws(beginDataMigration, /running/);
	const dossier = await job.completion;
	assert.equal(dossier.status, "ready", dossier.notices.join("\n"));
	assert.deepEqual(called.sort(), ["evidence", "method", "skeleton"]);
	assert.equal(readDossier(job.paper.id)?.meta.title, "Tiny Paper");
	const dir = paperDirectory(job.paper.id);
	assert.deepEqual(fs.readFileSync(path.join(dir, "paper.pdf")), Buffer.from(fixture));
	assert.match(fs.readFileSync(path.join(dir, "paper.md"), "utf8"), /--- Page 1 ---/);
	const png = fs.readFileSync(path.join(dir, "pages/p-001.png"));
	assert(png.length < 1024 * 1024);
	assert(Math.max(png.readUInt32BE(16), png.readUInt32BE(20)) <= 1600);
	assert.equal(readPaperIndex(job.paper.id)?.references.filter(r => r.kind === "figure").length, 1);
	assert.equal(addPaper(fixture, { runPass: async () => { throw Error("must reuse"); } }).reused, true);
	const response = await getDossier(new Request("http://localhost"), { params: Promise.resolve({ id: job.paper.id }) });
	assert.equal((await response.json()).dossier.status, "ready");
	assert.equal((await getPage(new Request("http://localhost"), { params: Promise.resolve({ id: job.paper.id, n: "1" }) })).headers.get("content-type"), "image/png");
	assert.equal((await list()).status, 200);
	const rebuilt = addPaper(fixture, { rebuild: true, runPass: async pass => passes[pass] });
	assert.equal(rebuilt.reused, false);
	assert.equal((await rebuilt.completion).status, "ready");
});
test("index distinguishes labels, prefers captions, retains outline and display equation numbers", () => {
	const index = buildPaperIndex([{ kind: "text", number: 1, markdown: "# Introduction\nFigures and Tables are useful.\nSee Fig. 2 and Eq. (3).\n\nFigure 2: A caption.\n\nTable 1: Results\n\nAlgorithm 1: Solve\n\ny = x (4)" }]);
	assert.equal(index.outline[0]?.heading, "Introduction");
	assert(!index.references.some(r => r.number === "s"));
	assert.equal(index.references.find(r => r.kind === "figure")?.caption, "Figure 2: A caption.");
	assert(index.references.some(r => r.kind === "equation" && r.number === "3"));
	assert(index.references.some(r => r.kind === "equation" && r.number === "4"));
});
test("lint flags missing figures, invalid pages, symbol tables, references and invented numbers", () => {
	const d = complete(); d.figures = []; d.claims[0]!.page = 99; d.claims[0]!.text = "Accuracy is 99.9%"; d.equations[0]!.symbols = [];
	const index = buildPaperIndex([{ kind: "text", number: 1, markdown: "Figure 1: Model.\nEquation 1: y=x.\nAccuracy 95%." }]);
	const notices = lintDossier(d, index, "Accuracy 95%.");
	assert(notices.some(n => n.includes("Missing Figure 1")));
	assert(notices.some(n => n.includes("Invalid page 99")));
	assert(notices.some(n => n.includes("symbol table")));
	assert(notices.some(n => n.includes("99.9%")));
});
test("actual builder marks missing figure and bad page partial", async () => {
	const d = structuredClone(passes); d.skeleton.figures = []; d.skeleton.claims[0]!.page = 42;
	const result = await addPaper(fixture, { rebuild: true, runPass: async pass => d[pass] }).completion;
	assert.equal(result.status, "partial");
	assert(result.notices.some(n => n.includes("Missing Figure 1")));
	assert(result.notices.some(n => n.includes("Invalid page 42")));
});
test("all-image PDF refuses OCR cleanly; mixed PDF is partial", async () => {
	const scanned = tinyPdf([{ image: true }]);
	let called = false;
	const failure = await addPaper(scanned, { runPass: async () => { called = true; return {}; } }).completion;
	assert.equal(failure.status, "failed"); assert.deepEqual(failure.notices, ["OCR not supported (v1)"]); assert.equal(called, false);
	const mixed = tinyPdf([{ runs: [{ text: "Accuracy is 95%.", x: 72, y: 700 }] }, { image: true }]);
	const partial = await addPaper(mixed, { runPass: async pass => passes[pass] }).completion;
	assert.equal(partial.status, "partial"); assert(partial.notices.some(n => n.includes("image-only pages 2")));
});
test("validator rejects invalid ids, missing citations and duplicate ids", () => {
	assert.throws(() => parseDossier({ ...complete(), claims: [{ ...passes.skeleton.claims[0], id: "../C1" }] }));
	assert.throws(() => parseDossier({ ...complete(), prerequisites: [{ concept: "Math" }] }));
	assert.throws(() => parseDossier({ ...complete(), claims: [passes.skeleton.claims[0], passes.skeleton.claims[0]] }));
});
test("route traversal, invalid page bounds, malformed upload and arXiv URL rejection", async () => {
	for (const id of ["..", "../../auth.json", "%2e%2e", "a".repeat(17)]) {
		assert.equal((await getDossier(new Request("http://localhost"), { params: Promise.resolve({ id }) })).status, 400);
		assert.equal((await getPage(new Request("http://localhost"), { params: Promise.resolve({ id, n: "1" }) })).status, 400);
	}
	for (const n of ["../1", "0", "1001", "1.png"]) assert.equal((await getPage(new Request("http://localhost"), { params: Promise.resolve({ id: "a".repeat(16), n }) })).status, 400);
	assert.equal((await POST(new Request("http://localhost/api/papers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ arxivId: "https://evil.test/1" }) }))).status, 400);
	assert.equal(parseArxivId("https://arxiv.org/abs/1706.03762v7"), "1706.03762v7");
	assert.throws(() => addPaper(new Uint8Array(MAX_PAPER_BYTES + 1)), /25 MiB/);
	assert.throws(() => addPaper(new Uint8Array([1, 2])), /PDF/);
	assert(MANAGED_ITEMS.includes("papers"));
});

test("structured PDF reader requires a viewed equation page and accepts corrected submission", async () => {
	const { runPdfReaderAgent } = await import("../src/agent/subagents/pdf-reader.ts");
	const { createFauxCore, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const { Type } = await import("typebox");
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	const file = path.join(root, "reader.pdf"); fs.writeFileSync(file, fixture);
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "all" })]),
		fauxAssistantMessage([fauxToolCall("submit_dossier", { equation: "y=x", page: 1 })]),
		fauxAssistantMessage([fauxToolCall("pdf_render", { pages: "1", dpi: 100 })]),
		fauxAssistantMessage([fauxToolCall("submit_dossier", { equation: "y=x", page: 1 })]),
	]);
	let attempts = 0;
	const result = await runPdfReaderAgent({ path: file, question: "Read equation" }, { maxIterations: 5, engine: { model: faux.getModel(), streamFn: faux.streamSimple }, submit: { parameters: Type.Object({ equation: Type.String(), page: Type.Number() }), validate(raw, rendered) { attempts++; assert(rendered.has(1), "View equation page first"); return raw; } } });
	assert.equal(attempts, 2);
	assert.deepEqual(JSON.parse(result.brief), { equation: "y=x", page: 1 });
	assert(result.pagesRead.includes(1));
});


test("page-count cap refuses before agent work; multipart scan upload follows real route", async () => {
	const tooLong = tinyPdf(Array.from({ length: 1001 }, () => ({})));
	const refused = await addPaper(tooLong, { runPass: async () => { throw Error("must not run"); } }).completion;
	assert.equal(refused.status, "failed"); assert(refused.notices.includes("Too long. Max 1,000 pages."));
	const scan = tinyPdf([{ image: "inline" }]);
	const form = new FormData(); form.set("file", new File([scan], "scan.pdf", { type: "application/pdf" }));
	const response = await POST(new Request("http://localhost/api/papers", { method: "POST", body: form }));
	assert.equal(response.status, 202);
	const added = await response.json();
	const result = await addPaper(scan).completion;
	assert.equal(result.status, "failed"); assert.deepEqual(result.notices, ["OCR not supported (v1)"]);
	assert.equal((await getDossier(new Request("http://localhost"), { params: Promise.resolve({ id: added.id }) })).status, 200);
});

test("imported source resolution refuses arbitrary paths and enforces course scope", async () => {
	const { stores } = await import("../src/server/stores.ts");
	const { paperInput } = await import("../src/server/papers.ts");
	const file = path.join(root, "imported.pdf"); fs.writeFileSync(file, fixture);
	stores.graphStore.upsertSource({ id: "src_paperfixture", filePath: file, importedAt: new Date().toISOString(), extractions: [] });
	const req = (body: unknown) => new Request("http://localhost/api/papers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	await assert.rejects(paperInput(req({ path: path.join(root, "other.pdf") })), /not found/);
	await assert.rejects(paperInput(req({ sourceId: "src_paperfixture", courseId: "crs_missing" })), /outside this course/);
	assert.deepEqual((await paperInput(req({ sourceId: "src_paperfixture" }))).bytes, fixture);
});
