import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ShowImageDetails } from "../../core/contracts/chat.ts";
import type { Dossier, PaperIndex } from "../../core/contracts/paper.ts";
import { paperItems, paperOutline } from "../../core/paper-outline.ts";
import { serverExecute } from "../tool-execute.ts";
import { resizeImage } from "../image-processing/resize.ts";
import { checkImageDimensions } from "./learner-image-dimensions.ts";
import type { PlanToolContext } from "./plan.ts";

const noInput = Type.Object({});
const itemInput = Type.Object({ id: Type.String({ minLength: 1, description: "Exact dossier item id, e.g. M2 or Q1." }) });
const sectionInput = Type.Object({ page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })), heading: Type.Optional(Type.String({ minLength: 1 })) });
const figureInput = Type.Object({ id: Type.Optional(Type.String({ minLength: 1, description: "Dossier item id with a page citation, e.g. F1 or Q2. Never a file path." })), page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })), caption: Type.Optional(Type.String({ maxLength: 500 })) });
const OUTPUT_CAP = 12000;
const IMAGE_CAP = 180 * 1024;

/** All filenames are fixed/generated; canonical containment also rejects
 * symlinks out of the dossier. Never use learner filesystem grants here. */
export interface PaperToolSource {
	readDossier(): Dossier | null;
	readIndex(): PaperIndex | null;
	directory(): string;
	pageName(page: number): string;
}

function paperFile(source: PaperToolSource, name: string): string {
	const directory = fs.realpathSync(source.directory());
	const file = fs.realpathSync(path.join(directory, name));
	const relative = path.relative(directory, file);
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Paper file escapes the dossier directory");
	if (!fs.statSync(file).isFile()) throw new Error("Paper file is not a regular file");
	return file;
}
function bounded(text: string): string { return text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}\n[Truncated; request a narrower item or section.]` : text; }

export function paperTools(ctx: PlanToolContext, source?: PaperToolSource): Record<string, AgentTool<any>> {
	const record = ctx.chatStore.getChat(ctx.chatId);
	if (!source || !record?.paper || (record.kind && record.kind !== "teach")) return {};
	const dossier = () => { const d = source.readDossier(); if (!d) throw new Error("Paper dossier is not available yet"); return d; };
	return {
		paper_outline: {
			name: "paper_outline", label: "paper_outline", description: "Read the paper dossier status, problem, insight, notices and compact item outline. Use paper_item for full entries.", parameters: noInput,
			execute: serverExecute("paper_outline", noInput, async () => {
				const d = dossier();
				return bounded(`${paperOutline(d, 9000)}\nProblem (p. ${d.problem.page}): ${d.problem.gap}\nInsight: ${d.insight}\nNotices: ${d.notices.join("; ") || "none"}`);
			}),
		},
		paper_item: {
			name: "paper_item", label: "paper_item", description: "Read a complete dossier item including its physical PDF page and source quote when available. Unknown ids are errors.", parameters: itemInput,
			execute: serverExecute("paper_item", itemInput, async ({ id }) => {
				const item = paperItems(dossier()).find(item => item.id === id);
				if (!item) throw new Error(`Unknown paper item: ${id}`);
				return { text: JSON.stringify(item), details: item };
			}),
		},
		paper_section: {
			name: "paper_section", label: "paper_section", description: "Read bounded paper.md text by one physical PDF page or an exact indexed heading. Choose exactly one selector. No paths accepted.", parameters: sectionInput,
			execute: serverExecute("paper_section", sectionInput, async ({ page, heading }) => {
				if ((page === undefined) === (heading === undefined)) throw new Error("Choose exactly one of page or heading");
				const file = paperFile(source, "paper.md");
				if (fs.statSync(file).size > 16 * 1024 * 1024) throw new Error("Paper Markdown exceeds the reading limit");
				const text = fs.readFileSync(file, "utf8");
				if (page !== undefined) {
					if (!Number.isInteger(page) || page < 1 || page > 1000) throw new Error("Invalid paper page");
					const pages = [...text.matchAll(/^--- Page (\d+) ---\s*$/gm)];
					const i = pages.findIndex(p => Number(p[1]) === page);
					if (i < 0) throw new Error(`No text for paper page ${page}; use paper_figure if it is image-only`);
					return bounded(text.slice(pages[i]!.index, pages[i + 1]?.index));
				}
				const entry = source.readIndex()?.outline.find(item => item.heading.toLowerCase() === heading!.trim().toLowerCase());
				if (!entry) throw new Error(`Unknown paper heading: ${heading}`);
				const marker = text.indexOf(`--- Page ${entry.page} ---`);
				if (marker < 0) throw new Error("Heading page has no extracted text");
				const tail = text.slice(marker);
				const lines = tail.split("\n");
				const start = lines.findIndex(line => line.replace(/^#{1,6}\s+/, "").trim().toLowerCase() === entry.heading.toLowerCase());
				if (start < 0) throw new Error("Indexed heading is missing from paper text");
				const rest = lines.slice(start + 1);
				const end = rest.findIndex(line => /^(#{1,6})\s/.test(line) && line.match(/^#+/)![0].length <= entry.level);
				return bounded([lines[start], ...rest.slice(0, end < 0 ? undefined : end)].join("\n"));
			}),
		},
		paper_figure: {
			name: "paper_figure", label: "paper_figure", description: "Show and inspect one paper page as an image card, selected by dossier id or physical PDF page (exactly one). Useful for equations, figures and tables. Reads only this paper's stored pages; no paths accepted.", parameters: figureInput,
			execute: serverExecute("paper_figure", figureInput, async ({ id, page, caption }, { signal }) => {
				if ((id === undefined) === (page === undefined)) throw new Error("Choose exactly one of id or page");
				const d = dossier();
				const item = id === undefined ? undefined : paperItems(d).find(item => item.id === id);
				if (id !== undefined && !item) throw new Error(`Unknown paper item: ${id}`);
				const n = page ?? item!.page;
				// Inferred limitations may carry no page citation.
				if (n === undefined) throw new Error(`Paper item ${id} cites no page; choose a page instead`);
				const index = source.readIndex();
				if (index && n > index.pageCount) throw new Error(`Unknown paper page: ${n}`);
				const file = paperFile(source, source.pageName(n));
				if (fs.statSync(file).size > 1024 * 1024) throw new Error("Paper page exceeds the image reading limit");
				const bytes = fs.readFileSync(file);
				checkImageDimensions(bytes, "image/png");
				signal?.throwIfAborted();
				const image = await resizeImage(bytes, "image/png", { maxWidth: 1600, maxHeight: 1600, maxBytes: IMAGE_CAP });
				signal?.throwIfAborted();
				if (!image || Buffer.from(image.data, "base64").length > IMAGE_CAP || (image.mimeType !== "image/png" && image.mimeType !== "image/jpeg")) throw new Error("Could not fit paper page within the model image budget");
				const snapshotId = createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex");
				ctx.chatStore.saveImageSnapshot(ctx.chatId, snapshotId, { ...image, mimeType: image.mimeType });
				const details: ShowImageDetails = { path: file, caption: caption?.trim() || `${d.meta.title} — p. ${n}`, mimeType: image.mimeType, snapshotId, width: image.width, height: image.height };
				return { text: `Shown paper page ${n}${id ? ` (${id})` : ""}. Cite p. ${n}.`, images: [{ data: image.data, mimeType: image.mimeType }], details };
			}),
		},
	};
}
