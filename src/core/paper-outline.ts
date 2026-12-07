import type { Dossier } from "./contracts/paper.ts";

/** Hard character budget (~1800 tokens) for live dossier data; doctrine is fixed. */
const OUTLINE_BUDGET = 7200;
export function paperItems(dossier: Dossier) {
	return [...dossier.prerequisites, ...dossier.claims, ...dossier.components, ...dossier.equations, ...dossier.figures, ...dossier.experiments, ...dossier.ablations, ...dossier.limitations];
}
export function paperOutline(dossier: Dossier, budget = OUTLINE_BUDGET): string {
	const lines = [`Dossier status: ${dossier.status}`, `Title: ${dossier.meta.title.slice(0, 300)}`];
	for (const item of paperItems(dossier)) {
		const label = "concept" in item ? item.concept : "text" in item ? item.text : "name" in item ? item.name : "role" in item ? item.role : "label" in item ? `${item.label}: ${item.caption}` : "setup" in item ? item.setup : item.removed;
		const line = `${item.id}${item.page === undefined ? "" : ` (p. ${item.page})`}: ${label.replace(/\s+/g, " ").slice(0, 170)}`;
		if (lines.join("\n").length + line.length + 80 > budget) { lines.push("[Outline truncated; use paper_outline / paper_item for more.]"); break; }
		lines.push(line);
	}
	return lines.join("\n");
}
