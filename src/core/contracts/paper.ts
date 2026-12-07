import { z } from "zod";

const text = z.string().min(1);
const page = z.number().int().positive();
const strings = z.array(text);
const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}[1-9]\\d*$`));
export const paperIdSchema = z.string().regex(/^[a-f0-9]{16}$/);
export const paperStatusSchema = z.enum(["building", "ready", "partial", "failed"]);
export const paperMetaSchema = z.object({ title: text, authors: strings, year: z.number().int().nullable(), venue: z.string(), arxivId: z.string().optional() });
export const claimSchema = z.object({ id: id("C"), text, kind: z.enum(["main", "supporting"]), evidence: z.array(z.string().regex(/^[EA][1-9]\d*$/)), page, quote: text.optional() });
export const componentSchema = z.object({ id: id("M"), name: text, does: text, inputs: text, outputs: text, whyNeeded: text, alternatives: strings, equations: z.array(id("Q")), page });
export const equationSchema = z.object({ id: id("Q"), label: text.optional(), latex: text, page, role: text, symbols: z.array(z.object({ sym: text, meaning: text, shape: text.optional() })), confidence: z.enum(["high", "medium", "low"]) });
export const figureSchema = z.object({ id: z.string().regex(/^[FT][1-9]\d*$/), label: text, caption: text, page, image: z.string().regex(/^pages\/p-\d{3,4}\.png$/), showsWhat: text, howToRead: text });
export const experimentSchema = z.object({ id: id("E"), setup: text, baselines: strings, metric: text, headlineNumbers: text, supports: z.array(id("C")), page });
export const ablationSchema = z.object({ id: id("A"), removed: text, effect: text, mechanism: text, page });
export const limitationSchema = z.object({ id: id("L"), text, stated: z.boolean(), page: page.optional() });
export const prerequisiteSchema = z.object({ id: id("P"), concept: text, whyNeeded: text, depth: text, page });
export const glossarySchema = z.object({ term: text, meaning: text, page });
const problemSchema = z.object({ gap: text, priorApproaches: strings, whyTheyFail: text, page });
// What each model pass submits. Claim evidence and figure images are filled in
// by the builder: no pass can guess another pass's ids, and the image path
// follows from the page.
export const skeletonPassSchema = z.object({ meta: paperMetaSchema, problem: problemSchema, insight: text, claims: z.array(claimSchema.omit({ evidence: true })), prerequisites: z.array(prerequisiteSchema), figures: z.array(figureSchema.omit({ image: true })), glossary: z.array(glossarySchema) });
export const methodPassSchema = z.object({ components: z.array(componentSchema), equations: z.array(equationSchema) });
const evidenceShape = { experiments: z.array(experimentSchema), ablations: z.array(ablationSchema), limitations: z.array(limitationSchema) };
export const evidencePassSchema = z.object({ ...evidenceShape, claimEvidence: z.array(z.object({ claim: id("C"), evidence: claimSchema.shape.evidence })) });
export type SkeletonPass = z.infer<typeof skeletonPassSchema>;
export type MethodPass = z.infer<typeof methodPassSchema>;
export type EvidencePass = z.infer<typeof evidencePassSchema>;
export const dossierSchema = skeletonPassSchema.extend({ claims: z.array(claimSchema), figures: z.array(figureSchema) }).extend(methodPassSchema.shape).extend(evidenceShape).extend({ status: paperStatusSchema, notices: strings, builtAt: text }).superRefine((d, ctx) => {
	const seen = new Set<string>();
	for (const item of [...d.claims, ...d.components, ...d.equations, ...d.figures, ...d.experiments, ...d.ablations, ...d.limitations, ...d.prerequisites]) {
		if (seen.has(item.id)) ctx.addIssue({ code: "custom", message: `Duplicate item id ${item.id}` });
		seen.add(item.id);
	}
});
export type Dossier = z.infer<typeof dossierSchema>;
export type PaperStatus = Dossier["status"];
export interface PaperEntry { id: string; title: string; status: PaperStatus; pageCount: number; builtAt: string; notices: string[] }
export interface PaperIndex {
	pageCount: number;
	outline: { heading: string; level: number; page: number }[];
	/** `captioned`: a caption line (or, for equations, the numbered display line)
	 *  was found; false = the label was only mentioned in running text. */
	references: { kind: "figure" | "table" | "equation" | "algorithm"; number: string; label: string; page: number; caption: string; captioned: boolean }[];
	imageOnlyPages: number[];
}
export function parseDossier(value: unknown): Dossier { return dossierSchema.parse(value); }
export const isPaperId = (value: string): boolean => paperIdSchema.safeParse(value).success;
