import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-paper-test-"));
process.env.LH_DATA_DIR = root;
delete process.env.LH_DATA_CONFIG_FILE;
const { addPaper, buildPaperIndex, lintDossier, readPaper, listPapers, MAX_PAPER_BYTES } = await import("../src/server/paper-dossier.ts");
const { readDossier, writeDossier, paperDirectory, readPaperIndex } = await import("../src/store/papers.ts");
const { parseDossier } = await import("../src/core/contracts/paper.ts");
const { repeatedResults } = await import("../src/server/paper-checks.ts");
const { GET: getDossier } = await import("../app/api/papers/[id]/route.ts");
const { GET: getPage } = await import("../app/api/papers/[id]/pages/[n]/route.ts");
const { POST, GET: list } = await import("../app/api/papers/route.ts");
const { parseArxivId, paperInput } = await import("../src/server/papers.ts");
const { beginDataMigration } = await import("../src/store/data-write-gate.ts");
const { MANAGED_ITEMS } = await import("../electron/data-location.cjs");
after(() => fs.rmSync(root, { recursive: true }));

const passes = {
	skeleton: { meta: { title: "Tiny Paper", authors: ["A. Author"], year: 2026, venue: "Test" }, problem: { gap: "Test gap", priorApproaches: ["Baseline"], whyTheyFail: "Weak baseline", page: 1 }, insight: "A better model", claims: [{ id: "C1", text: "Accuracy is 95%.", kind: "main", page: 1 }], prerequisites: [{ id: "P1", concept: "Accuracy", whyNeeded: "Metric", depth: "Basic", page: 1 }], figures: [{ id: "F1", label: "Figure 1", caption: "Figure 1: Model.", page: 1, showsWhat: "Model", howToRead: "Follow arrows" }], glossary: [{ term: "Accuracy", meaning: "Correct fraction", page: 1 }] },
	method: { components: [{ id: "M1", name: "Model", does: "Predicts", inputs: "Data", outputs: "Labels", whyNeeded: "Learn patterns", alternatives: ["Baseline"], equations: ["Q1"], page: 1 }], equations: [{ id: "Q1", label: "Equation 1", latex: "y=x", role: "Identity", symbols: [{ sym: "x", meaning: "Input" }, { sym: "y", meaning: "Output" }], page: 1, confidence: "high" }] },
	evidence: { experiments: [{ id: "E1", setup: "Test data", baselines: ["Baseline"], metric: "Accuracy", headlineNumbers: "95%", supports: ["C1"], page: 1 }], ablations: [], limitations: [{ id: "L1", text: "Only test data", stated: true, page: 1 }, { id: "L2", text: "Inferred scope", stated: false }], claimEvidence: [{ claim: "C1", evidence: ["E1"] }] },
};
const stub = async (pass: keyof typeof passes) => passes[pass];
const page = (tag = "") => ({ runs: [
	{ text: `Tiny Paper${tag}`, x: 72, y: 740, size: 20 },
	{ text: "1 Introduction", x: 72, y: 700, size: 14 },
	{ text: "Accuracy is 95%. The model is y=x.", x: 72, y: 670 },
	{ text: "Figure 1: Model.", x: 72, y: 630 },
	{ text: "Equation 1: y=x", x: 72, y: 600 },
] });
const fixture = tinyPdf([page()]);
const complete = () => parseDossier({
	...passes.skeleton, ...passes.method, experiments: passes.evidence.experiments, ablations: [], limitations: passes.evidence.limitations,
	claims: [{ ...passes.skeleton.claims[0], evidence: ["E1"] }], figures: [{ ...passes.skeleton.figures[0], image: "pages/p-001.png" }],
	status: "ready", notices: [], builtAt: new Date().toISOString(),
});
const textPage = (markdown: string, number = 1) => ({ kind: "text" as const, number, markdown });
const fixtureFile = (name: string) => new Uint8Array(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const params = <T>(value: T) => ({ params: Promise.resolve(value) });

test("deterministic conversion, bounded PNG persistence, structured passes, cache and HTTP reads", async () => {
	const called: string[] = [];
	const job = addPaper(fixture, { runPass: async pass => { called.push(pass); return passes[pass]; } });
	assert.equal(job.paper.status, "building");
	assert.throws(beginDataMigration, /running/);
	const dossier = await job.completion;
	assert.equal(dossier.status, "ready", dossier.notices.join("\n"));
	assert.equal(called[0], "skeleton", "the evidence pass needs the claim ids");
	assert.deepEqual([...called].sort(), ["evidence", "method", "skeleton"]);
	assert.deepEqual(dossier.claims[0]!.evidence, ["E1"]);
	assert.equal(dossier.figures[0]!.image, "pages/p-001.png");
	assert.equal(readDossier(job.paper.id)?.meta.title, "Tiny Paper");
	const dir = paperDirectory(job.paper.id);
	assert.deepEqual(fs.readFileSync(path.join(dir, "paper.pdf")), Buffer.from(fixture));
	assert.match(fs.readFileSync(path.join(dir, "paper.md"), "utf8"), /--- Page 1 ---/);
	const png = fs.readFileSync(path.join(dir, "pages/p-001.png"));
	assert(png.length < 1024 * 1024);
	assert(Math.max(png.readUInt32BE(16), png.readUInt32BE(20)) <= 1600);
	assert.equal(readPaperIndex(job.paper.id)?.references.filter(r => r.kind === "figure").length, 1);
	assert.equal(addPaper(fixture, { runPass: async () => { throw Error("must reuse"); } }).reused, true);
	const response = await getDossier(new Request("http://localhost"), params({ id: job.paper.id }));
	assert.equal((await response.json()).dossier.status, "ready");
	assert.equal((await getPage(new Request("http://localhost"), params({ id: job.paper.id, n: "1" }))).headers.get("content-type"), "image/png");
	assert.equal((await getPage(new Request("http://localhost"), params({ id: job.paper.id, n: "2" }))).status, 404);
	assert((await (await list()).json()).papers.some((p: { id: string }) => p.id === job.paper.id));
	const rebuilt = addPaper(fixture, { rebuild: true, runPass: stub });
	assert.equal(rebuilt.reused, false);
	assert.equal((await rebuilt.completion).status, "ready");
});

test("a real multi-page fixture renders every page and indexes the text layer", async () => {
	const result = await addPaper(fixtureFile("sample-3page.pdf"), { runPass: stub });
	const dossier = await result.completion;
	assert.notEqual(dossier.status, "failed", dossier.notices.join("\n"));
	assert.equal(readPaperIndex(result.paper.id)?.pageCount, 3);
	assert.deepEqual(fs.readdirSync(path.join(paperDirectory(result.paper.id), "pages")).sort(), ["p-001.png", "p-002.png", "p-003.png"]);
});

test("failed and interrupted builds are visible and rebuilt on the next add", async () => {
	const bytes = tinyPdf([page(" retry")]);
	const first = addPaper(bytes, { runPass: async () => { throw Error("no model"); } });
	const failed = await first.completion;
	assert.equal(failed.status, "failed");
	assert.deepEqual(failed.notices, ["skeleton pass failed: no model", "method pass failed: no model", "evidence pass failed: no model"]);
	const again = addPaper(bytes, { runPass: stub });
	assert.equal(again.reused, false);
	await again.completion;
	writeDossier(first.paper.id, { ...readDossier(first.paper.id)!, status: "building" });
	assert.equal(readPaper(first.paper.id)?.status, "failed");
	assert.equal(listPapers().find(p => p.id === first.paper.id)?.status, "failed");
	const resumed = addPaper(bytes, { runPass: stub });
	assert.equal(resumed.reused, false);
	assert.equal((await resumed.completion).status, "ready");
});

test("one failed pass keeps the others and does not list everything it would have covered", async () => {
	const result = await addPaper(tinyPdf([page(" half")]), { runPass: async pass => { if (pass === "method") throw Error("boom"); return passes[pass]; } }).completion;
	assert.equal(result.status, "partial");
	assert.equal(result.claims.length, 1);
	assert.deepEqual(result.notices, ["method pass failed: boom"]);
});

test("duplicate ids fail that pass instead of leaving the dossier stuck", async () => {
	const result = await addPaper(tinyPdf([page(" dup")]), { runPass: async pass => pass === "skeleton" ? { ...passes.skeleton, claims: [passes.skeleton.claims[0], passes.skeleton.claims[0]] } : passes[pass] }).completion;
	assert.equal(result.status, "partial");
	assert(result.notices.some(n => n.includes("skeleton pass failed: Duplicate item id C1")), result.notices.join("\n"));
});

test("index prefers real captions over prose, joins wrapped captions and skips other papers' figures", () => {
	const index = buildPaperIndex([textPage([
		"# Introduction", "Figures and Tables are useful.", "See Fig. 2 and Eq. (3).", "Compare Figure 9 of [12].",
		"Figure 2: A caption that wraps onto a", "second line.", "Body text follows here.",
		"Table 2: Results of the main comparison.", "Table 2 summarizes the results.",
		"Figure 1: (a) test accuracy.", "Figure 1(a) shows the fraction.",
		"<pad> <EOS> Figure 7: Attention heads.",
		"Algorithm 1: Solve", "y = x (4)",
	].join("\n\n"))]);
	assert.equal(index.outline[0]?.heading, "Introduction");
	const find = (kind: string, number: string) => index.references.find(r => r.kind === kind && r.number === number);
	assert.equal(find("figure", "2")?.caption, "Figure 2: A caption that wraps onto a second line.");
	assert.equal(find("table", "2")?.caption, "Table 2: Results of the main comparison.");
	assert.equal(find("figure", "1")?.caption, "Figure 1: (a) test accuracy.");
	assert.equal(find("figure", "9"), undefined);
	assert.equal(find("figure", "7")?.caption, "Figure 7: Attention heads.");
	assert.equal(find("equation", "3")?.captioned, false);
	assert.equal(find("equation", "4")?.captioned, true);
	assert(!index.references.some(r => r.number === "s"));
});

test("lint flags coverage, pages, symbols, captions, quotes, numbers and links", () => {
	const markdown = "--- Page 1 ---\n\nFigure 1: Model.\n\nEquation 1: y=x.\n\nAccuracy reaches 95% on 1,000 ex-\n\namples.\n\n--- Page 2 ---\n\nTable 1: Scores.";
	const index = buildPaperIndex([textPage("Figure 1: Model.\n\nEquation 1: y=x."), textPage("Table 1: Scores.", 2)]);
	const clean = complete();
	clean.figures.push({ id: "T1", label: "Table 1", caption: "Table 1: Scores.", page: 2, image: "pages/p-002.png", showsWhat: "Scores", howToRead: "Rows" });
	clean.claims[0]!.quote = "95% on 1000 examples";
	clean.claims[0]!.text = "Accuracy is 95 % on 1000 examples.";
	assert.deepEqual(lintDossier(clean, index, markdown), []);

	const bad = structuredClone(clean);
	bad.claims[0]!.page = 99; bad.claims[0]!.text = "Accuracy is 99.9%"; bad.claims[0]!.quote = "never written"; bad.claims[0]!.evidence = ["E7"];
	bad.equations = []; bad.figures = [{ ...bad.figures[0]!, page: 2, caption: "Figure 1: Something else entirely." }, { ...bad.figures[0]!, id: "F8", label: "Figure 8" }];
	bad.experiments[0]!.headlineNumbers = "12.5 BLEU"; bad.limitations = [{ id: "L1", text: "x", stated: true }];
	const notices = lintDossier(bad, index, markdown).join("\n");
	for (const expected of [/Invalid page 99 on C1/, /Unverified number 99\.9 in C1/, /Quote in C1/, /Unknown evidence E7 in C1/, /Missing Equation 1/, /Missing Table 1/, /F1 cites p\. 2/, /F1 caption differs/, /F8 \(Figure 8\) has no matching caption/, /Unverified number 12\.5 in E1/, /Stated limitation L1/, /Unknown equation Q1 in M1/]) assert.match(notices, expected);
	const noSymbols = structuredClone(clean); noSymbols.equations[0]!.symbols = [];
	assert.deepEqual(lintDossier(noSymbols, index, markdown), ["Missing symbol table for Q1 (p. 1)"]);
});

test("lint flags results cited to a page that does not hold them", () => {
	const markdown = "--- Page 1 ---\n\nLabel smoothing of 0.1 is used.\n\n--- Page 2 ---\n\n0.0 4.67 25.3\n\n0.2 5.47 25.7";
	const index = buildPaperIndex([textPage("Label smoothing of 0.1 is used."), textPage("0.0 4.67 25.3", 2)]);
	const d = complete(); d.figures = []; d.equations = []; d.components[0]!.equations = []; d.claims[0]!.text = "x"; d.experiments[0]!.headlineNumbers = "none";
	d.ablations = [{ id: "A1", removed: "smoothing", effect: "0.0 gives 4.67 and 25.3; 0.2 gives 5.47 and 25.7", mechanism: "Inferred: x", page: 1 }];
	assert.deepEqual(lintDossier(d, index, markdown), ["A1 cites p. 1 but its results are on p. 2"]);
	d.ablations[0]!.page = 2;
	assert.deepEqual(lintDossier(d, index, markdown), []);
});

test("flattened powers of ten are flagged, and repeated result rows are listed for the re-read", () => {
	const markdown = "--- Page 1 ---\n\nCost 2.3 · 1019 FLOPs. 5.75 24.5";
	const index = buildPaperIndex([textPage("Cost 2.3 · 1019 FLOPs. 5.75 24.5")]);
	const d = complete(); d.figures = []; d.equations = []; d.components[0]!.equations = []; d.claims[0]!.text = "x";
	d.experiments[0]!.headlineNumbers = "cost 2.3 · 1019 FLOPs";
	assert.deepEqual(lintDossier(d, index, markdown), ['Flattened power of ten "2.3 · 1019" in E1: write it as 10^N']);
	d.experiments[0]!.headlineNumbers = "28×106 parameters";
	assert.match(lintDossier(d, index, "--- Page 1 ---\n\n28 106").join(), /Flattened power of ten "28×106"/);
	for (const size of ["1024×1024 images", "7×7×1024 features", "5 × 100 runs"]) {
		d.experiments[0]!.headlineNumbers = size;
		assert.deepEqual(lintDossier(d, index, "--- Page 1 ---\n\n1024 7 5 100"), [], size);
	}
	d.experiments[0]!.headlineNumbers = "cost 2.3 · 10^19 FLOPs";
	assert.deepEqual(lintDossier(d, index, "--- Page 1 ---\n\n2.3 10 19"), []);
	const row = (id: string, effect: string) => ({ id, removed: "x", effect, mechanism: "y", page: 1 });
	assert.deepEqual(repeatedResults([row("A1", "d_model=256: PPL 5.75, BLEU 24.5"), row("A2", "d_ff=256: PPL 5.75, BLEU 24.5; d_ff=1024: PPL 5.12, BLEU 25.4")]),
		['A1 "d_model=256: PPL 5.75, BLEU 24.5" and A2 "d_ff=256: PPL 5.75, BLEU 24.5"']);
});

test("the built dossier is partial when a figure is missing or a page does not exist", async () => {
	const d = structuredClone(passes); d.skeleton.figures = []; d.skeleton.claims[0]!.page = 42;
	const result = await addPaper(fixture, { rebuild: true, runPass: async pass => d[pass] }).completion;
	assert.equal(result.status, "partial");
	assert(result.notices.some(n => n.includes("Missing Figure 1")));
	assert(result.notices.some(n => n.includes("Invalid page 42")));
});

test("scanned PDFs refuse OCR cleanly; a mixed PDF is partial", async () => {
	let called = false;
	for (const scanned of [tinyPdf([{ image: true }]), fixtureFile("scanned-ccitt.pdf")]) {
		const failure = await addPaper(scanned, { runPass: async () => { called = true; return {}; } }).completion;
		assert.equal(failure.status, "failed"); assert.deepEqual(failure.notices, ["OCR not supported (v1)"]);
	}
	assert.equal(called, false);
	const mixed = tinyPdf([page(" mixed"), { image: true }]);
	const partial = await addPaper(mixed, { runPass: stub }).completion;
	assert.equal(partial.status, "partial"); assert(partial.notices.some(n => n.includes("image-only pages 2")));
});

test("validator rejects invalid ids, missing citations and duplicate ids", () => {
	assert.throws(() => parseDossier({ ...complete(), claims: [{ ...complete().claims[0], id: "../C1" }] }));
	assert.throws(() => parseDossier({ ...complete(), prerequisites: [{ concept: "Math" }] }));
	assert.throws(() => parseDossier({ ...complete(), claims: [complete().claims[0], complete().claims[0]] }));
});

test("route traversal, invalid page bounds, malformed input and arXiv URL rejection", async () => {
	for (const id of ["..", "../../auth.json", "%2e%2e", "a".repeat(17), "A".repeat(16)]) {
		assert.equal((await getDossier(new Request("http://localhost"), params({ id }))).status, 400);
		assert.equal((await getPage(new Request("http://localhost"), params({ id, n: "1" }))).status, 400);
		assert.throws(() => paperDirectory(id), /Invalid paper id/);
	}
	for (const n of ["../1", "0", "1001", "1.png"]) assert.equal((await getPage(new Request("http://localhost"), params({ id: "a".repeat(16), n }))).status, 400);
	assert.equal((await getDossier(new Request("http://localhost"), params({ id: "a".repeat(16) }))).status, 404);
	const post = (body: unknown) => POST(new Request("http://localhost/api/papers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
	for (const body of [{ arxivId: "https://evil.test/1" }, { arxivId: "https://[" }, { arxivId: "1706.03762/../../x" }, {}]) assert.equal((await post(body)).status, 400);
	assert.equal(parseArxivId("https://arxiv.org/abs/1706.03762v7"), "1706.03762v7");
	assert.equal(parseArxivId("https://arxiv.org/pdf/1502.03167v3.pdf"), "1502.03167v3");
	assert.throws(() => addPaper(new Uint8Array(MAX_PAPER_BYTES + 1)), /25 MiB/);
	assert.throws(() => addPaper(new Uint8Array([1, 2])), /PDF/);
	assert(MANAGED_ITEMS.includes("papers"));
});

test("page-count cap refuses before agent work; multipart scan upload follows the real route", async () => {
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
	assert.equal((await getDossier(new Request("http://localhost"), params({ id: added.id }))).status, 200);
});

test("imported source resolution refuses arbitrary paths, enforces course scope and reports a missing original", async () => {
	const { stores } = await import("../src/server/stores.ts");
	const file = path.join(root, "imported.pdf"); fs.writeFileSync(file, fixture);
	stores.graphStore.upsertSource({ id: "src_paperfixture", filePath: file, importedAt: new Date().toISOString(), extractions: [] });
	stores.graphStore.upsertSource({ id: "src_papergone", filePath: path.join(root, "gone.pdf"), importedAt: new Date().toISOString(), extractions: [] });
	const req = (body: unknown) => new Request("http://localhost/api/papers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	await assert.rejects(paperInput(req({ path: path.join(root, "other.pdf") })), /not found/);
	await assert.rejects(paperInput(req({ sourceId: "src_paperfixture", courseId: "crs_missing" })), /outside this course/);
	await assert.rejects(paperInput(req({ sourceId: "src_papergone" })), /Upload the file instead/);
	assert.deepEqual((await paperInput(req({ sourceId: "src_paperfixture" }))).bytes, fixture);
});

test("paperPage refuses symlinks escaping the paper directory", async () => {
	const job = addPaper(tinyPdf([page(" symlink")]), { runPass: stub });
	const result = await job.completion;
	assert.equal(result.status, "ready");
	const dir = paperDirectory(job.paper.id);
	const outside = path.join(root, "outside-secret.png");
	fs.writeFileSync(outside, Buffer.from("secret-bytes"));
	const indexPath = path.join(dir, "index.json");
	const index = JSON.parse(fs.readFileSync(indexPath, "utf8")) as { pageCount: number };
	fs.writeFileSync(indexPath, JSON.stringify({ ...index, pageCount: 2 }));
	const link = path.join(dir, "pages/p-002.png");
	fs.symlinkSync(outside, link);
	try {
		await assert.rejects(getPage(new Request("http://localhost"), params({ id: job.paper.id, n: "2" })), /escapes the dossier/);
	} finally {
		fs.unlinkSync(link);
	}
});

test("course-folder PDFs resolve through paperInput by both path and sourceId", async () => {
	const { stores } = await import("../src/server/stores.ts");
	const { courseFileSourceId } = await import("../src/server/course-sources.ts");
	const courseDir = path.join(root, "ml-course");
	fs.mkdirSync(courseDir, { recursive: true });
	const absPdf = path.join(courseDir, "lecture.pdf");
	fs.writeFileSync(absPdf, fixture);
	const sourceId = courseFileSourceId(absPdf);
	const courseId = "crs_ml_paper";
	const prevCourses = stores.courseStore.read();
	stores.graphStore.upsertSource({ id: sourceId, filePath: "ml-course/lecture.pdf", importedAt: new Date().toISOString(), extractions: [] });
	stores.courseStore.write({
		...prevCourses,
		courses: [...prevCourses.courses, { id: courseId, name: "ML", createdAt: new Date().toISOString(), includes: [], folders: [{ id: "fld_ml", path: courseDir, addedAt: new Date().toISOString() }] }],
		membership: { ...prevCourses.membership, [sourceId]: courseId },
		folderFiles: {
			...prevCourses.folderFiles,
			[absPdf]: { courseId, folderId: "fld_ml", sourceId, sha256: "abc", extractedAt: new Date().toISOString() },
		},
	});
	const req = (body: unknown) => new Request("http://localhost/api/papers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	try {
		assert.deepEqual((await paperInput(req({ path: absPdf, courseId }))).bytes, fixture);
		assert.deepEqual((await paperInput(req({ sourceId, courseId }))).bytes, fixture);
		assert.deepEqual((await paperInput(req({ path: absPdf }))).bytes, fixture);
		await assert.rejects(paperInput(req({ sourceId, courseId: "crs_other" })), /outside this course/);
	} finally {
		stores.courseStore.write(prevCourses);
	}
});

test("model stage: a failed request is resent, and results on a table page need the page viewed", async () => {
	const { createFauxCore, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	const turns: Record<string, number> = {};
	let evidenceHistory = "";
	const respond = (context: { messages: unknown[] }) => {
		const text = JSON.stringify(context.messages);
		const pass = text.includes("learning dossier skeleton") ? "skeleton" : text.includes("complete method") ? "method" : "evidence";
		const turn = turns[pass] = (turns[pass] ?? 0) + 1;
		if (pass === "skeleton" && turn === 1) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "GitHub Copilot request failed. Check the connection." });
		if (pass === "method") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "GitHub Copilot usage limit reached." });
		if (turn === (pass === "skeleton" ? 2 : 1)) return fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "all" })]);
		const submit = (value: object) => fauxAssistantMessage([fauxToolCall("submit_dossier", value as Parameters<typeof fauxToolCall>[1])]);
		const table = { id: "T1", label: "Table 1", caption: "Table 1: Scores.", page: 1, showsWhat: "Scores", howToRead: "Rows" };
		if (pass === "skeleton") return submit({ ...passes.skeleton, figures: [...passes.skeleton.figures, table] });
		evidenceHistory = text;
		return turn === 3 ? fauxAssistantMessage([fauxToolCall("pdf_render", { pages: "1", dpi: 100 })]) : submit(passes.evidence);
	};
	faux.setResponses(Array.from({ length: 20 }, () => respond));
	const withTable = page(" retrying");
	withTable.runs.push({ text: "Table 1: Scores.", x: 72, y: 560 });
	const result = await addPaper(tinyPdf([withTable]), { engine: { model: faux.getModel(), streamFn: faux.streamSimple }, retryDelaysMs: [0] }).completion;
	assert.match(evidenceHistory, /View page 1 \(Table 1\) with pdf_render BEFORE/);
	assert.match(evidenceHistory, /Not accepted yet\. Look again at the table image\(s\) on page 1/);
	assert.equal(result.claims.length, 1, "the skeleton survives one failed request");
	assert.equal(result.experiments.length, 1);
	assert.equal(result.status, "partial");
	assert.equal(result.notices.length, 1, result.notices.join("\n"));
	assert.match(result.notices[0]!, /method pass failed: .*usage limit/);
	assert.equal(turns.method, 1, "a quota refusal is not resent");
});

test("model stage: the real reader loop views equation pages, is corrected by the checks and links claims", async () => {
	const { createFauxCore, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	const seen: Record<string, string[]> = { skeleton: [], method: [], evidence: [] };
	const respond = (context: { messages: unknown[] }) => {
		const text = JSON.stringify(context.messages);
		const pass = text.includes("learning dossier skeleton") ? "skeleton" : text.includes("complete method") ? "method" : "evidence";
		const log = seen[pass]!;
		log.push(text);
		const turn = log.length;
		if (turn === 1) return fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "all" })]);
		const submit = (value: object) => fauxAssistantMessage([fauxToolCall("submit_dossier", value as Parameters<typeof fauxToolCall>[1])]);
		// skeleton: first answer drops the figure; method: first answer cites an unviewed page.
		if (pass === "skeleton") return submit(turn === 2 ? { ...passes.skeleton, figures: [] } : passes.skeleton);
		if (pass === "method") return turn === 3 ? fauxAssistantMessage([fauxToolCall("pdf_render", { pages: "1", dpi: 100 })]) : submit(passes.method);
		return submit(passes.evidence);
	};
	faux.setResponses(Array.from({ length: 20 }, () => respond));
	const result = await addPaper(tinyPdf([page(" faux")]), { engine: { model: faux.getModel(), streamFn: faux.streamSimple } }).completion;
	assert.equal(result.status, "ready", result.notices.join("\n"));
	assert.match(seen.skeleton!.at(-1)!, /Missing Figure 1/);
	assert.match(seen.method!.at(-1)!, /View equation page 1 with pdf_render BEFORE/);
	assert.match(seen.evidence![0]!, /Claims already extracted/);
	assert.deepEqual(result.claims[0]!.evidence, ["E1"]);
	assert.equal(result.figures.length, 1);
});
