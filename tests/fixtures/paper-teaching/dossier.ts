import { parseDossier } from "../../../src/core/contracts/paper.ts";
export function fixtureDossier() {
	return parseDossier({
		meta: { title: "Tiny Mechanism Paper", authors: ["A. Author"], year: 2026, venue: "Fixture" },
		problem: { gap: "A sum forgets which input mattered.", priorApproaches: ["Uniform sum"], whyTheyFail: "All inputs have the same weight.", page: 1 },
		insight: "Weight inputs by relevance.",
		claims: [
			{ id: "C1", text: "Weighting improves the fixture task.", kind: "main", evidence: ["E1"], page: 1, quote: "The weighted model scored 90%." },
			{ id: "C2", text: "A supporting observation.", kind: "supporting", evidence: [], page: 1 },
		],
		components: [{ id: "M1", name: "Weighted sum", does: "Combines inputs", inputs: "Two scalars", outputs: "A scalar", whyNeeded: "Select relevant evidence", alternatives: ["Mean"], equations: ["Q1"], page: 1 }],
		equations: [{ id: "Q1", latex: "y=ax", role: "Weight an input", symbols: [{ sym: "a", meaning: "weight", shape: "scalar" }, { sym: "x", meaning: "input", shape: "scalar" }], confidence: "high", page: 1 }],
		figures: [{ id: "F1", label: "Figure 1", caption: "Weighted inputs", page: 1, image: "pages/p-001.png", showsWhat: "The mechanism", howToRead: "Left to right" }],
		experiments: [{ id: "E1", setup: "Fixture inputs", baselines: ["Mean"], metric: "Accuracy", headlineNumbers: "90% versus 80%", supports: ["C1"], page: 1 }],
		ablations: [{ id: "A1", removed: "Weights", effect: "Accuracy drops", mechanism: "Relevant input loses priority", page: 1 }],
		limitations: [{ id: "L1", text: "Only two inputs were tested.", stated: true, page: 1 }, { id: "L2", text: "May fail on noise.", stated: false, page: 1 }],
		prerequisites: [{ id: "P1", concept: "Weighted averages", whyNeeded: "Understand the sum", depth: "A numeric example", page: 1 }],
		glossary: [{ term: "Weight", meaning: "A scalar multiplier", page: 1 }],
		status: "ready", notices: [], builtAt: "2026-12-07T00:00:00Z",
	});
}
