import fs from "node:fs";
import path from "node:path";
import type { ChatRecord } from "../core/contracts/chat.ts";
import { paperOutline } from "../core/paper-outline.ts";
import type { PaperToolSource } from "../agent/tools/paper.ts";
import { paperCoverage } from "../core/paper-coverage.ts";
import { registerSessionConclusionPreCheck } from "../core/session-conclusion.ts";
import { readDossier, readPaperIndex, paperDirectory, paperPageName } from "../store/papers.ts";

export function paperSegment(record: ChatRecord | null): string | null {
	if (!record?.paper || (record.kind && record.kind !== "teach")) return null;
	const doctrine = fs.readdirSync(path.join(process.cwd(), "src/agent/prompts/paper")).filter(name => /^\d+-[\w.-]+\.md$/.test(name)).sort().map(name => fs.readFileSync(path.join(process.cwd(), "src/agent/prompts/paper", name), "utf8").trim()).join("\n\n");
	const dossier = readDossier(record.paper.id);
	const coverage = dossier ? paperCoverage(record.tree, record.messages, dossier) : null;
	return [doctrine, `Paper session: ${record.paper.id}`, dossier ? paperOutline(dossier) : "Dossier status: building\nNo dossier items available yet; probe prerequisites only.", coverage ? `Coverage: ${coverage.touched.length}/${coverage.required.length} required items touched. Uncovered: ${coverage.uncovered.join(", ").slice(0, 1200) + (coverage.uncovered.join(", ").length > 1200 ? " … (use conclude_session for the full uncovered list)" : "") || "none"}` : null].filter(Boolean).join("\n\n");
}

// Loaded by both the turn composition root and learner conclusion route. Reads fresh
// on every conclusion, including turns before the first teacher construction.
registerSessionConclusionPreCheck(record => {
	if (!record.paper || (record.kind && record.kind !== "teach")) return null;
	const dossier = readDossier(record.paper.id);
	return dossier ? { uncovered: paperCoverage(record.tree, record.messages, dossier).uncovered } : null;
});

/** The agent receives only this paper's fixed storage operations. */
export function paperToolSourceFor(record: ChatRecord | null): PaperToolSource | undefined {
	if (!record?.paper || (record.kind && record.kind !== "teach")) return undefined;
	const id = record.paper.id;
	return { readDossier: () => readDossier(id), readIndex: () => readPaperIndex(id), directory: () => paperDirectory(id), pageName: paperPageName };
}
