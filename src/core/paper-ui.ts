/** Pure client-safe helpers for Research Paper mode UI. */

export type PaperGoal = "understand" | "reproduce" | "critique";

export const PAPER_GOALS: Record<PaperGoal, { label: string; description: string }> = {
	understand: {
		label: "Understand",
		description: "Learn every concept, what was built, and why it works.",
	},
	reproduce: {
		label: "Reproduce",
		description: "Trace architecture, equations, hyperparameters, and implementation details.",
	},
	critique: {
		label: "Critique",
		description: "Test claims against ablations, assumptions, and failure modes.",
	},
};

export function isPdfFilename(value: string | null | undefined): boolean {
	return typeof value === "string" && /\.pdf$/i.test(value.trim());
}

/** Parse an arXiv ID or https://arxiv.org/(abs|pdf)/... URL matching server validation. */
export function parseClientArxivInput(raw: string): { ok: true; arxivId: string } | { ok: false; error: string } {
	let id = raw.trim();
	if (!id) return { ok: false, error: "Enter an arXiv ID or https://arxiv.org URL." };
	if (/^https?:/i.test(id)) {
		let url: URL;
		try {
			url = new URL(id);
		} catch {
			return { ok: false, error: "Invalid arXiv URL." };
		}
		if (url.protocol !== "https:" || !["arxiv.org", "www.arxiv.org"].includes(url.hostname) || url.port) {
			return { ok: false, error: "Expected an https://arxiv.org URL." };
		}
		id = url.pathname.replace(/^\/(abs|pdf)\//, "").replace(/\.pdf$/, "");
	}
	if (!/^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v[1-9]\d*)?$/.test(id)) {
		return { ok: false, error: "Invalid arXiv ID (expected e.g. 1706.03762v7)." };
	}
	return { ok: true, arxivId: id };
}

export function studyPaperHref(target: string | { sourceId?: string; sourcePath?: string; label?: string | null }, labelArg?: string | null): string {
	const opts = typeof target === "string" ? { sourceId: target, label: labelArg } : target;
	const params = new URLSearchParams({ mode: "paper" });
	if (opts.sourceId?.trim()) params.set("sourceId", opts.sourceId.trim());
	if (opts.sourcePath?.trim()) params.set("sourcePath", opts.sourcePath.trim());
	if (opts.label?.trim()) params.set("sourceLabel", opts.label.trim());
	return `/chat/new?${params.toString()}`;
}

export function paperPageImageUrl(paperId: string, page: number): string {
	return `/api/papers/${encodeURIComponent(paperId)}/pages/${page}`;
}

export function figureWalkthroughMessage(label: string): string {
	const trimmed = label.trim();
	const normalized = /^fig\.?\s+/i.test(trimmed)
		? trimmed.replace(/^fig\.?\s+/i, "Figure ")
		: /^\d+$/.test(trimmed)
			? `Figure ${trimmed}`
			: trimmed;
	return `Walk me through ${normalized || "this figure"}`;
}

export function buildPaperOpeningMessage(paperTitle: string, goal?: PaperGoal | "", note?: string): string {
	const title = paperTitle.trim() || "this paper";
	const cleanNote = note?.trim() ?? "";
	const goalSuffix = goal ? ` (goal: ${goal})` : "";
	if (cleanNote) {
		return goal ? `${cleanNote}\n\nPaper: ${title} · Goal: ${goal}` : cleanNote;
	}
	return `Teach me "${title}"${goalSuffix}.`;
}

export interface PaperCoverageLike {
	coveredIds?: readonly string[];
	covered?: readonly string[];
}

/**
 * Swap point for R2's paperCoverage: resolves the set of covered dossier item IDs
 * (e.g. C1, M1) when coverage data is available, or an empty set otherwise.
 */
export function coveredPaperItemIds(coverage?: PaperCoverageLike | null): ReadonlySet<string> {
	if (!coverage) return new Set();
	return new Set(coverage.coveredIds ?? coverage.covered ?? []);
}
