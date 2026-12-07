/**
 * The dossier's deterministic half: the label/heading index built from the PDF
 * text layer, and the checks that compare model output against it. The same
 * checks run inside each model pass (so the model can correct itself) and over
 * the finished dossier (so whatever is left becomes a visible notice).
 */
import type { PdfPage } from "../agent/subagents/pdf-markdown.ts";
import type { Dossier, EvidencePass, MethodPass, PaperIndex, SkeletonPass } from "../core/contracts/paper.ts";

type Reference = PaperIndex["references"][number];

const NUMBER = String.raw`([1-9]\d*(?:\.\d+)?|[A-Z]\.?\d+)`;
const KEYWORD = "(Figure|FIGURE|Fig\\.|FIG\\.|Table|TABLE|Algorithm|ALGORITHM)";
// How sure a line start is a caption: "Table 2:" beats "Table 2." (which a
// wrapped sentence can produce) beats "Table 2 Results" (no punctuation).
const CAPTION_FORMS: { rank: number; pattern: RegExp }[] = [
	{ rank: 3, pattern: new RegExp(`^${KEYWORD}\\s*${NUMBER}\\s*[:|—–]`) },
	{ rank: 2, pattern: new RegExp(`^${KEYWORD}\\s*${NUMBER}\\.(?:\\s|$)`) },
	{ rank: 1, pattern: new RegExp(`^${KEYWORD}\\s*${NUMBER}\\s+(?=[A-Z])`) },
];
const MENTION = new RegExp(`\\b(Figure|Fig\\.|Table|Eq\\.|Equation|Algorithm)\\s*\\(?${NUMBER}\\)?(?![\\w])`, "gi");
// "Figure 3 of [12]" is another paper's figure.
const FOREIGN = /^\s*(?:\([a-z]\)\s*)?(?:of|in|from)\s+(?:\[\d|[A-Z][\p{L}'-]+\s+(?:et al|and\s+[A-Z]))/u;
const CAPTION_LINES = 8;

function kindOf(name: string): Reference["kind"] {
	const lower = name.toLowerCase();
	return lower.startsWith("fig") ? "figure" : lower === "table" ? "table" : lower.startsWith("eq") ? "equation" : "algorithm";
}
const labelOf = (kind: Reference["kind"], number: string) => `${kind[0]!.toUpperCase()}${kind.slice(1)} ${number}`;
// Drops Markdown markers and the symbol tokens a figure's own artwork can leave
// in front of its caption ("<pad> Figure 4: …").
const plain = (line: string) => line.replace(/^(?:<[^<>\s]{1,20}>|[#>*\s•|-])+/, "").trim();

/** The caption line plus its wrapped continuation: stops at a line ending a
 *  sentence, at a visibly short line, or before the next caption. */
function captionAt(lines: string[], start: number): string {
	const out = [plain(lines[start]!)];
	const width = out[0]!.length;
	for (let i = start + 1; i < lines.length && out.length < CAPTION_LINES; i++) {
		if (/\.\)?$/.test(out.at(-1)!)) break;
		const next = plain(lines[i]!);
		if (/^\d+$/.test(next) || /^#/.test(lines[i]!) || CAPTION_FORMS.some((f) => f.pattern.test(next))) break;
		out.push(next);
		if (next.length < width * 0.6) break;
	}
	return out.join(" ");
}

export function buildPaperIndex(pages: readonly PdfPage[]): PaperIndex {
	const index: PaperIndex = { pageCount: pages.length, outline: [], references: [], imageOnlyPages: pages.filter((p) => p.kind === "image-only").map((p) => p.number) };
	const refs = new Map<string, Reference & { rank: number }>();
	const add = (kind: Reference["kind"], number: string, page: number, caption: string, rank: number) => {
		const key = `${kind}:${number}`;
		const old = refs.get(key);
		if (!old || rank > old.rank) refs.set(key, { kind, number, label: labelOf(kind, number), page, caption, captioned: rank > 0, rank });
	};
	for (const p of pages) {
		if (p.kind !== "text") continue;
		const lines = p.markdown.split("\n").filter((line) => line.trim());
		for (const [i, line] of lines.entries()) {
			const heading = /^(#{1,6})\s+(.+)$/.exec(line);
			if (heading) index.outline.push({ heading: heading[2]!, level: heading[1]!.length, page: p.number });
			else {
				const numbered = /^(\d+(?:\.\d+)*)\.?\s+([A-Z][^.!?]{2,100})$/.exec(line.trim());
				if (numbered && Number(numbered[1]!.split(".")[0]) < 100) index.outline.push({ heading: line.trim(), level: Math.min(6, numbered[1]!.split(".").length), page: p.number });
				else if (/^(Abstract|References|Appendix)$/i.test(line.trim())) index.outline.push({ heading: line.trim(), level: 1, page: p.number });
			}
			for (const form of CAPTION_FORMS) {
				const match = form.pattern.exec(plain(line));
				if (!match) continue;
				add(kindOf(match[1]!), match[2]!, p.number, captionAt(lines, i), form.rank);
				break;
			}
		}
		for (const m of p.markdown.matchAll(MENTION)) {
			if (FOREIGN.test(p.markdown.slice(m.index + m[0].length, m.index + m[0].length + 80).replace(/\s+/g, " "))) continue;
			const kind = kindOf(m[1]!);
			add(kind, m[2]!, p.number, p.markdown.slice(m.index, m.index + 200).split("\n")[0]!.trim(), 0);
		}
		// Display equations are commonly numbered only as "(1)" at a line's end.
		for (const m of p.markdown.matchAll(/(?:^|\n)[^\n]*?\(([1-9]\d*)\)[ \t]*(?=\n|$)/g)) {
			const line = m[0].trim();
			const context = p.markdown.slice(Math.max(0, m.index - 400), m.index + m[0].length);
			if (!/[=∈∑√∏]|softmax/.test(context) || line.length > 300) continue;
			add("equation", m[1]!, p.number, line, 1);
		}
	}
	index.references = [...refs.values()]
		.map(({ rank: _rank, ...ref }) => ref)
		.sort((a, b) => a.page - b.page || a.label.localeCompare(b.label, undefined, { numeric: true }));
	return index;
}

// ─── checks ──────────────────────────────────────────────────────────────────

function normalise(text: string): string {
	return text.normalize("NFKC").replace(/­/g, "").replace(/[−–]/g, "-").replace(/(\p{L})-\s*\n\s*(\p{L})/gu, "$1$2");
}
/** Numbers as magnitudes: sign, percent sign and thousands separators do not
 *  decide whether a figure is the paper's. */
export function numberTokens(text: string): string[] {
	return (normalise(text).match(/(?<![\p{L}\d_^.])\d+(?:,\d{3})*(?:\.\d+)?/gu) ?? []).map((n) => n.replace(/,/g, ""));
}
/** Letters and digits only, so line wraps, hyphenation and spacing never matter. */
const squash = (text: string) => normalise(text).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

export interface CheckContext {
	index: PaperIndex;
	/** Physical page number → that page's text-layer Markdown. */
	pages: ReadonlyMap<number, string>;
	numbers: ReadonlySet<string>;
}

export function checkContext(index: PaperIndex, markdown: string): CheckContext {
	const pages = new Map<number, string>();
	const parts = markdown.split(/^--- Page (\d+) ---$/m);
	for (let i = 1; i < parts.length; i += 2) pages.set(Number(parts[i]), parts[i + 1]!);
	if (!pages.size) pages.set(1, markdown);
	return { index, pages, numbers: new Set(numberTokens(markdown)) };
}

function checkPages(items: { id?: string; page?: number }[], ctx: CheckContext, what = "item"): string[] {
	return items.flatMap((item) => item.page === undefined || item.page <= ctx.index.pageCount
		? []
		: [`Invalid page ${item.page} on ${item.id ?? what}: the PDF has ${ctx.index.pageCount} pages`]);
}
function checkNumbers(id: string, text: string, page: number, ctx: CheckContext): string[] {
	return [...new Set(numberTokens(text))].filter((n) => !ctx.numbers.has(n))
		.map((n) => `Unverified number ${n} in ${id} (p. ${page}): not in the text layer`);
}
/** Results quoted from a table or paragraph should be findable on the page
 *  cited. Only a clear mismatch counts: most of an item's decimal results are
 *  on some other page. */
function checkResultPage(id: string, text: string, page: number, ctx: CheckContext): string[] {
	const results = [...new Set(numberTokens(text).filter((n) => n.includes(".") && ctx.numbers.has(n)))];
	if (results.length < 2) return [];
	let best = { page, found: 0 };
	let cited = 0;
	for (const [number, markdown] of ctx.pages) {
		const present = new Set(numberTokens(markdown));
		const found = results.filter((n) => present.has(n)).length;
		if (number === page) cited = found;
		if (found > best.found) best = { page: number, found };
	}
	return cited * 2 < best.found ? [`${id} cites p. ${page} but its results are on p. ${best.page}`] : [];
}
/** The text layer drops superscripts, so 10^19 extracts as "1019" and passes
 *  the number check while reading as a different quantity. */
function checkExponents(id: string, text: string): string[] {
	// "2.3 · 1019" or a table's "28×106", but not sizes such as 1024×1024 or 5×100.
	const flat = /(?:(?<![\d.×]\s?)\d(?:\.\d+)?\s*[·×⋅]\s*10[1-9]\d?|\d+\s*×\s*10[3-9])(?![\d^.])/.exec(text);
	return flat ? [`Flattened power of ten "${flat[0]}" in ${id}: write it as 10^N`] : [];
}
/** Result clauses that carry the same decimals: sometimes two rows really tie,
 *  sometimes one row was reported twice under different settings. */
export function repeatedResults(ablations: EvidencePass["ablations"]): string[] {
	const seen = new Map<string, string>();
	const out: string[] = [];
	for (const a of ablations) for (const clause of a.effect.split(";")) {
		const key = numberTokens(clause).filter((n) => n.includes(".")).join(" / ");
		if (!key.includes("/")) continue;
		const first = seen.get(key);
		if (first === undefined) seen.set(key, `${a.id} "${clause.trim()}"`);
		else out.push(`${first} and ${a.id} "${clause.trim()}"`);
	}
	return out;
}
export function duplicateIds(items: { id: string }[]): string[] {
	const seen = new Set<string>();
	return items.flatMap(({ id }) => seen.has(id) ? [`Duplicate item id ${id}`] : (seen.add(id), []));
}

const figureId = (ref: Reference) => `${ref.kind === "figure" ? "F" : "T"}${ref.number}`;
type FigureLike = SkeletonPass["figures"][number];
const refMatches = (ref: Reference, figure: FigureLike) =>
	(ref.kind === "figure" || ref.kind === "table") &&
	(squash(figure.label) === squash(ref.label) || squash(figure.label) === squash(`Fig. ${ref.number}`) && ref.kind === "figure" || figure.id === figureId(ref));

export function checkSkeleton(part: SkeletonPass, ctx: CheckContext): string[] {
	const out = [
		...checkPages([...part.claims, ...part.prerequisites, ...part.figures], ctx),
		...checkPages(part.glossary, ctx, "glossary entry"),
		...checkPages([part.problem], ctx, "problem"),
	];
	const captions = ctx.index.references.filter((r) => r.kind === "figure" || r.kind === "table");
	for (const ref of captions) {
		const figure = part.figures.find((f) => refMatches(ref, f));
		if (!figure) {
			out.push(ref.captioned ? `Missing ${ref.label} (p. ${ref.page})` : `Missing ${ref.label}: mentioned on p. ${ref.page} but no caption was found in the text layer`);
			continue;
		}
		if (!ref.captioned) continue;
		if (figure.page !== ref.page) out.push(`${figure.id} cites p. ${figure.page} but the ${ref.label} caption is on p. ${ref.page}`);
		const opening = squash(ref.caption.replace(/^\S+\s*[\w.]+\s*[:.|—–]?/, "")).slice(0, 24);
		if (opening && !squash(figure.caption).includes(opening)) out.push(`${figure.id} caption differs from the paper's: it begins "${ref.caption.slice(0, 80)}"`);
	}
	for (const figure of part.figures) {
		if (!captions.some((ref) => refMatches(ref, figure))) out.push(`${figure.id} (${figure.label}) has no matching caption in the text layer (p. ${figure.page})`);
	}
	for (const claim of part.claims) {
		out.push(...checkNumbers(claim.id, claim.text, claim.page, ctx));
		if (claim.quote && !squash(ctx.pages.get(claim.page) ?? "").includes(squash(claim.quote))) out.push(`Quote in ${claim.id} is not on p. ${claim.page}`);
	}
	return out;
}

export function checkMethod(part: MethodPass, ctx: CheckContext): string[] {
	const out = checkPages([...part.components, ...part.equations], ctx);
	for (const ref of ctx.index.references.filter((r) => r.kind === "equation")) {
		if (!part.equations.some((q) => q.label?.match(/[A-Z]?\.?\d+(?:\.\d+)?/)?.[0] === ref.number)) out.push(`Missing ${ref.label} (p. ${ref.page})`);
	}
	for (const eq of part.equations) if (!eq.symbols.length) out.push(`Missing symbol table for ${eq.id} (p. ${eq.page})`);
	const equations = new Set(part.equations.map((q) => q.id));
	for (const m of part.components) for (const q of m.equations) if (!equations.has(q)) out.push(`Unknown equation ${q} in ${m.id}`);
	return out;
}

export function checkEvidence(part: EvidencePass, claimIds: ReadonlySet<string>, ctx: CheckContext): string[] {
	const out = checkPages([...part.experiments, ...part.ablations, ...part.limitations], ctx);
	for (const e of part.experiments) {
		out.push(...checkNumbers(e.id, e.headlineNumbers, e.page, ctx), ...checkResultPage(e.id, e.headlineNumbers, e.page, ctx), ...checkExponents(e.id, e.headlineNumbers));
		for (const c of e.supports) if (!claimIds.has(c)) out.push(`Unknown claim ${c} in ${e.id}`);
	}
	for (const a of part.ablations) out.push(...checkNumbers(a.id, a.effect, a.page, ctx), ...checkResultPage(a.id, a.effect, a.page, ctx), ...checkExponents(a.id, a.effect));
	for (const l of part.limitations) if (l.stated && l.page === undefined) out.push(`Stated limitation ${l.id} cites no page`);
	const evidence = new Set([...part.experiments, ...part.ablations].map((item) => item.id));
	for (const link of part.claimEvidence) {
		if (!claimIds.has(link.claim)) out.push(`Unknown claim ${link.claim} in claimEvidence`);
		for (const e of link.evidence) if (!evidence.has(e)) out.push(`Unknown evidence ${e} in ${link.claim}`);
	}
	return out;
}

export type DossierPass = "skeleton" | "method" | "evidence";

/** `ran` limits the checks to the passes that delivered: a failed pass already
 *  has its own notice, and listing everything it would have covered is noise. */
export function lintDossier(dossier: Dossier, index: PaperIndex, markdown: string, ran: ReadonlySet<DossierPass> = new Set(["skeleton", "method", "evidence"])): string[] {
	const ctx = checkContext(index, markdown);
	const notices: string[] = [];
	if (ran.has("skeleton")) {
		notices.push(...checkSkeleton(dossier, ctx));
		if (!dossier.claims.length) notices.push("Incomplete model output: no claims");
	}
	if (ran.has("method")) {
		notices.push(...checkMethod(dossier, ctx));
		if (!dossier.components.length) notices.push("Incomplete model output: no method components");
	}
	if (ran.has("evidence")) {
		notices.push(...checkEvidence({ ...dossier, claimEvidence: dossier.claims.map((c) => ({ claim: c.id, evidence: c.evidence })) }, new Set(dossier.claims.map((c) => c.id)), ctx));
	}
	return [...new Set(notices)];
}
