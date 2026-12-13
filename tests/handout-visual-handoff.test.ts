import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import {
	buildSubagentSteer,
	type ChatRecord,
	type EmbeddedVisualDetails,
	type ImageSnapshot,
	type VisualResult,
} from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { collectSessionVisuals, sessionDigest } from "../src/core/session-digest.ts";
import { sessionMarkdown, visualArtifactMarkdown } from "../src/core/session-markdown.ts";
import { call, prose, result } from "./fixtures/handouts.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-handout-visual-handoff-"));
process.env.LH_DATA_DIR = dataDir;
process.env.LH_AUTH_FILE = path.join(dataDir, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const { chatStore } = await import("../src/store/chats.ts");
const { createEmbedSessionVisualTool } = await import("../src/agent/tools/session-visuals.ts");
const { createNotesAgent } = await import("../src/agent/teacher-agent.ts");
const { GET: exportMarkdown } = await import("../app/api/chats/[id]/markdown/route.ts");

function makeVisualSteer(jobId: string, toolCallId: string, visual: VisualResult): LhMessage {
	return buildSubagentSteer({ id: jobId, kind: "visual", toolCallId }, visual) as unknown as LhMessage;
}

describe("sessionDigest & collectSessionVisuals", () => {
	it("extracts SVG figures, Python animations, and show_image with stable V1/V2/V3 refs, excludes failures, and omits raw SVG/base64", () => {
		const svgContent = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="20" stroke="var(--lh-accent)"/></svg>';
		const secretBase64 = "U0VDUkVUX0JBU0U2NF9QSVhFTFM=";
		const snapshot: ImageSnapshot = { mimeType: "image/png", data: secretBase64, width: 120, height: 80 };

		const laterChat: ChatRecord = {
			id: "chat_b",
			title: "Wave optics",
			createdAt: "2026-12-02T10:00:00.000Z",
			updatedAt: "2026-12-02T10:00:00.000Z",
			messages: [
				call("vis_anim", "visual", { brief: "Animate constructive and destructive wave interference." }),
				result("vis_anim", "visual", "Dispatched"),
				makeVisualSteer("job_anim", "vis_anim", {
					svg: "",
					title: "Wave interference",
					notes: "Two coherent sources overlapping",
					generator: "manim",
					sourceCode: "from manim import *\nclass Wave(Scene): pass",
					media: {
						file: "wave-interference.mp4",
						mimeType: "video/mp4",
						engine: "manim",
						sourceCode: "from manim import *\nclass Wave(Scene): pass",
					},
				}),
				call("img_1", "show_image", { path: "/tmp/lab-bench.png", caption: "Optical bench setup" }),
				result("img_1", "show_image", {
					path: "/tmp/lab-bench.png",
					caption: "Optical bench setup",
					mimeType: "image/png",
					snapshotId: "snap_bench",
					width: 120,
					height: 80,
				}),
			],
			imageSnapshots: { snap_bench: snapshot },
		};

		const earlierChat: ChatRecord = {
			id: "chat_a",
			title: "Tangent lines",
			createdAt: "2026-12-01T10:00:00.000Z",
			updatedAt: "2026-12-01T10:00:00.000Z",
			messages: [
				call("vis_fail", "visual", { brief: "Broken figure" }),
				makeVisualSteer("job_fail", "vis_fail", { svg: "", notes: "Render failed" }),
				call("vis_svg", "visual", { brief: "Draw secant approaching tangent on y = x^2." }),
				result("vis_svg", "visual", "Dispatched"),
				makeVisualSteer("job_svg", "vis_svg", {
					svg: svgContent,
					title: "Secant to tangent",
					notes: "Shows delta x shrinking to 0",
					themeAware: true,
					generator: "svg",
				}),
			],
		};

		// Pass out of chronological order; sorting must still make earlierChat V1 and laterChat V2, V3.
		const collected = collectSessionVisuals([laterChat, earlierChat]);
		assert.deepEqual(
			collected.map((e) => ({ ref: e.ref, chat: e.sourceChatId, kind: e.kind })),
			[
				{ ref: "V1", chat: "chat_a", kind: "visual" },
				{ ref: "V2", chat: "chat_b", kind: "visual" },
				{ ref: "V3", chat: "chat_b", kind: "image" },
			],
		);
		assert.equal(collected[0]!.visualResult?.svg, svgContent);

		const digest = sessionDigest([laterChat, earlierChat]);
		assert.doesNotMatch(digest.text, /<circle|viewBox|U0VDUkVUX0JBU0U2NF9QSVhFTFM=|from manim import/);

		const parsed = JSON.parse(digest.text);
		assert.equal(parsed.sessions[0].id, "chat_a");
		assert.equal(parsed.sessions[0].visuals.length, 1);
		assert.deepEqual(parsed.sessions[0].visuals[0], {
			ref: "V1",
			sourceChatId: "chat_a",
			messageId: "steer_job_svg",
			kind: "visual",
			format: "svg",
			title: "Secant to tangent",
			brief: "Draw secant approaching tangent on y = x^2.",
			notes: "Shows delta x shrinking to 0",
			generator: "svg",
			hasImageSnapshot: false,
		});

		assert.equal(parsed.sessions[1].id, "chat_b");
		assert.equal(parsed.sessions[1].visuals.length, 2);
		assert.deepEqual(parsed.sessions[1].visuals[0], {
			ref: "V2",
			sourceChatId: "chat_b",
			messageId: "steer_job_anim",
			kind: "visual",
			format: "animation",
			title: "Wave interference",
			brief: "Animate constructive and destructive wave interference.",
			notes: "Two coherent sources overlapping",
			generator: "manim",
			hasImageSnapshot: false,
			mediaFile: "wave-interference.mp4",
		});
		assert.deepEqual(parsed.sessions[1].visuals[1], {
			ref: "V3",
			sourceChatId: "chat_b",
			messageId: "r_img_1",
			kind: "image",
			path: "/tmp/lab-bench.png",
			caption: "Optical bench setup",
			snapshotId: "snap_bench",
		});
	});

	it("preserves visuals under tight budgets and clips brief/notes to 300 chars before teacherProse", () => {
		const longBrief = `Brief: ${"axis label ".repeat(60)}`;
		const longNotes = `Notes: ${"detail ".repeat(80)}`;
		const chat: ChatRecord = {
			id: "chat_budget",
			title: "Budget test",
			createdAt: "2026-12-01T10:00:00.000Z",
			updatedAt: "2026-12-01T10:00:00.000Z",
			messages: [
				call("vis_1", "visual", { brief: longBrief }),
				makeVisualSteer("job_1", "vis_1", {
					svg: "<svg></svg>".replace("></", "><rect/></"),
					title: "Compact figure",
					notes: longNotes,
				}),
				prose("p1", "Long explanation ".repeat(1500)),
			],
		};

		const digest = sessionDigest([chat], { maxTokens: 1200 });
		const parsed = JSON.parse(digest.text);
		const visuals = parsed.sessions[0].visuals;
		assert.equal(visuals.length, 1);
		assert.equal(visuals[0].ref, "V1");
		assert.ok(visuals[0].brief.length <= 310);
		assert.match(visuals[0].brief, /\[trimmed\]$/);
		assert.ok(visuals[0].notes.length <= 310);
		assert.match(visuals[0].notes, /\[trimmed\]$/);
		assert.ok(digest.trimmed.some((t) => /teacher prose entries/.test(t)));
	});
});

describe("embed_session_visual tool", () => {
	it("resolves visualRef case-insensitively, copies imageSnapshots into the handout chat, and errors clearly when missing", async () => {
		const source = chatStore.createChat("Source Physics");
		const annotatedData = Buffer.from("annotated-circuit-png").toString("base64");
		const annotatedSnapId = createHash("sha256").update(Buffer.from(annotatedData, "base64")).digest("hex");
		const rawData = Buffer.from("raw-oscilloscope-jpg").toString("base64");
		const rawSnapId = createHash("sha256").update(Buffer.from(rawData, "base64")).digest("hex");
		const annotatedSnap: ImageSnapshot = { mimeType: "image/png", data: annotatedData, width: 320, height: 240 };
		const rawSnap: ImageSnapshot = { mimeType: "image/jpeg", data: rawData, width: 640, height: 480 };
		chatStore.saveImageSnapshot(source.id, annotatedSnapId, annotatedSnap);
		chatStore.saveImageSnapshot(source.id, rawSnapId, rawSnap);
		chatStore.saveMessages(source.id, [
			call("v1", "visual", { brief: "Circle the resistor", image: "/tmp/circuit.png" }),
			makeVisualSteer("j1", "v1", {
				svg: '<svg viewBox="0 0 100 100"><circle cx="20" cy="20" r="10"/></svg>',
				title: "Marked circuit",
				notes: "Resistor circled in accent color",
				image: { path: "/tmp/circuit.png", snapshotId: annotatedSnapId },
			}),
			call("v2", "show_image", { path: "/tmp/scope.jpg", caption: "Oscilloscope trace" }),
			result("v2", "show_image", {
				path: "/tmp/scope.jpg",
				caption: "Oscilloscope trace",
				mimeType: "image/jpeg",
				snapshotId: rawSnapId,
				width: 640,
				height: 480,
			}),
		]);

		const handout = chatStore.createChat("Handout Physics", "notes", undefined, {
			kind: "sessions",
			chatIds: [source.id],
			template: "revision",
		});

		const tool = createEmbedSessionVisualTool({
			chatId: handout.id,
			chatStore,
			sourceChatIds: [source.id],
		});

		const res1 = await tool.execute("tc1", { visualRef: " v1 ", caption: "Annotated circuit from session" });
		assert.equal(res1.isError, undefined);
		assert.equal(
			(res1.content[0] as { type: string; text: string }).text,
			"Embedded session visual V1 into the handout. Reference it directly in your surrounding notes.",
		);
		const d1 = res1.details as EmbeddedVisualDetails;
		assert.equal(d1.visualRef, "V1");
		assert.equal(d1.kind, "visual");
		assert.equal(d1.caption, "Annotated circuit from session");
		assert.equal(d1.visual?.image?.snapshotId, annotatedSnapId);

		const res2 = await tool.execute("tc2", { visualRef: "V2", caption: "Measured trace" });
		const d2 = res2.details as EmbeddedVisualDetails;
		assert.equal(d2.visualRef, "V2");
		assert.equal(d2.kind, "image");
		assert.equal(d2.image?.snapshotId, rawSnapId);

		// Both snapshots were copied into the handout chat record.
		const savedHandout = chatStore.getChat(handout.id)!;
		assert.deepEqual(savedHandout.imageSnapshots?.[annotatedSnapId], annotatedSnap);
		assert.deepEqual(savedHandout.imageSnapshots?.[rawSnapId], rawSnap);

		// Missing ref lists available refs.
		const missing = await tool.execute("tc3", { visualRef: "V99" });
		assert.equal(missing.isError, true);
		assert.match((missing.content[0] as { text: string }).text, /V1, V2/);

		// No visuals at all reports "none".
		const emptySource = chatStore.createChat("Empty");
		const emptyTool = createEmbedSessionVisualTool({
			chatId: handout.id,
			chatStore,
			sourceChatIds: [emptySource.id],
		});
		const noneRes = await emptyTool.execute("tc4", { visualRef: "V1" });
		assert.equal(noneRes.isError, true);
		assert.match((noneRes.content[0] as { text: string }).text, /none/);
	});
});

describe("createNotesAgent visual wiring", () => {
	it("registers visual (honoring toolToggles) and embed_session_visual (when notesSource is present), with 20-visuals.md prompt", () => {
		const faux = createFauxCore({});
		const source = chatStore.createChat("Source");
		const handout = chatStore.createChat("Handout", "notes", undefined, {
			kind: "sessions",
			chatIds: [source.id],
			template: "revision",
		});
		const quickNotes = chatStore.createChat("Quick Notes", "notes");

		const commonCtx = {
			chatStore,
			jobStore: {} as never,
			spawn: () => {},
			searchAvailable: () => false,
		};

		// Handout with default toggles: both visual and embed_session_visual + 20-visuals.md
		const handoutAgent = createNotesAgent(
			{ ...commonCtx, chatId: handout.id },
			{ chatId: handout.id, engine: { model: faux.getModel(), streamFn: faux.streamSimple } },
		);
		const handoutTools = handoutAgent.state.tools.map((t) => t.name);
		assert.ok(handoutTools.includes("visual"));
		assert.ok(handoutTools.includes("embed_session_visual"));
		assert.match(handoutAgent.state.systemPrompt, /embed_session_visual/);
		assert.match(handoutAgent.state.systemPrompt, /NEVER rewrite, re-emit, or duplicate the handout/);

		// Handout with toolToggles.visual = false: visual dropped, embed_session_visual + 20-visuals.md kept
		const handoutNoNewVisuals = createNotesAgent(
			{ ...commonCtx, chatId: handout.id },
			{
				chatId: handout.id,
				toolToggles: { visual: false },
				engine: { model: faux.getModel(), streamFn: faux.streamSimple },
			},
		);
		const noNewNames = handoutNoNewVisuals.state.tools.map((t) => t.name);
		assert.ok(!noNewNames.includes("visual"));
		assert.ok(noNewNames.includes("embed_session_visual"));
		assert.match(handoutNoNewVisuals.state.systemPrompt, /embed_session_visual/);

		// Quick notes with toolToggles.visual = false: neither visual nor embed_session_visual, 20-visuals.md omitted
		const quickNoVisuals = createNotesAgent(
			{ ...commonCtx, chatId: quickNotes.id },
			{
				chatId: quickNotes.id,
				toolToggles: { visual: false },
				engine: { model: faux.getModel(), streamFn: faux.streamSimple },
			},
		);
		const quickNames = quickNoVisuals.state.tools.map((t) => t.name);
		assert.ok(!quickNames.includes("visual"));
		assert.ok(!quickNames.includes("embed_session_visual"));
		assert.doesNotMatch(quickNoVisuals.state.systemPrompt, /NEVER rewrite, re-emit, or duplicate the handout/);
	});
});

describe("sessionMarkdown & route export with visuals", () => {
	it("renders SVG figures, Python animations, embedded visuals, and show_image cleanly in notes and includeVisuals modes", async () => {
		const svgRes: VisualResult = {
			svg: '<svg viewBox="0 0 10 10"><line x1="0" y1="0" x2="10" y2="10"/></svg>',
			title: "Diagonal",
			notes: "Unit slope line",
		};
		const animRes: VisualResult = {
			svg: "",
			title: "Oscillation",
			notes: "Damped sine wave",
			generator: "matplotlib",
			sourceCode: "import matplotlib.pyplot as plt\n",
			media: {
				file: "damped-osc.mp4",
				mimeType: "video/mp4",
				engine: "matplotlib",
				sourceCode: "import matplotlib.pyplot as plt\n",
			},
		};
		const annotatedSvg: VisualResult = {
			svg: '<svg viewBox="0 0 50 50"><rect width="10" height="10"/></svg>',
			title: "Annotated slide",
			notes: "Highlighted peak",
			image: { path: "/tmp/slides.pdf", snapshotId: "s1", page: 4 },
		};

		assert.equal(visualArtifactMarkdown({ svg: "", notes: "failed" }), null);

		const messages: LhMessage[] = [
			prose("m1", "## Summary\nHere is the key figure."),
			call("c_embed_svg", "embed_session_visual", { visualRef: "V1", caption: "Carried-over slope" }),
			result("c_embed_svg", "embed_session_visual", {
				visualRef: "V1",
				sourceChatId: "src_1",
				sourceMessageId: "steer_1",
				caption: "Carried-over slope",
				kind: "visual",
				visual: svgRes,
			} satisfies EmbeddedVisualDetails),
			call("c_embed_img", "embed_session_visual", { visualRef: "V2", caption: "Lab bench" }),
			result("c_embed_img", "embed_session_visual", {
				visualRef: "V2",
				sourceChatId: "src_1",
				sourceMessageId: "img_1",
				caption: "Lab bench",
				kind: "image",
				image: { path: "/tmp/bench.png", snapshotId: "s2" },
			} satisfies EmbeddedVisualDetails),
			call("c_show", "show_image", { path: "/tmp/graph.png", caption: "Velocity plot" }),
			result("c_show", "show_image", {
				path: "/tmp/graph.png",
				caption: "Velocity plot",
				mimeType: "image/png",
				snapshotId: "s3",
				width: 100,
				height: 100,
			}),
			call("c_vis", "visual", { brief: "Animate damped oscillation" }),
			result("c_vis", "visual", "Dispatched"),
			makeVisualSteer("j_anim", "c_vis", animRes),
			makeVisualSteer("j_annot", "c_annot", annotatedSvg),
		];

		// 1. Notes mode
		const notesMd = sessionMarkdown(messages, { title: "Physics Handout", notes: true });
		assert.match(notesMd, /^# Physics Handout/m);
		assert.match(notesMd, /#### Figure: Carried-over slope/);
		assert.match(notesMd, /```svg\n<svg viewBox="0 0 10 10">/);
		assert.match(notesMd, /!\[Lab bench\]\(\/tmp\/bench\.png\)/);
		assert.match(notesMd, /\*\*Figure:\*\* Velocity plot \(`\/tmp\/graph\.png`\)/);
		assert.match(notesMd, /#### Animated Illustration: Oscillation/);
		assert.match(notesMd, /!\[Oscillation\]\(\/api\/visual-media\/damped-osc\.mp4\)/);
		assert.match(notesMd, /\*Rendered with Matplotlib\.\*/);
		assert.match(notesMd, /<details><summary>Python source<\/summary>/);
		assert.match(notesMd, /\*\*Source image:\*\* `\/tmp\/slides\.pdf` \(p\. 4\)/);
		assert.doesNotMatch(notesMd, /\*visual result delivered\*/);

		// 2. Teach mode with includeVisuals: true skips dispatch ack & renders visual steer
		const teachVisualMd = sessionMarkdown(messages, { anchors: false, includeVisuals: true });
		assert.match(teachVisualMd, /### Teacher/);
		assert.match(teachVisualMd, /#### Animated Illustration: Oscillation/);
		assert.doesNotMatch(teachVisualMd, /\*visual result delivered\*/);

		// 3. Default mode preserves backward compatibility
		const defaultMd = sessionMarkdown(messages);
		assert.match(defaultMd, /\*visual result delivered\*/);
		assert.doesNotMatch(defaultMd, /#### Animated Illustration/);

		// 4. Route export uses includeVisuals: true for both teach and notes chats
		const handoutChat = chatStore.createChat("Exported Handout", "notes");
		chatStore.saveMessages(handoutChat.id, messages);
		const routeRes = await exportMarkdown(
			new Request(`http://localhost/api/chats/${handoutChat.id}/markdown`),
			{ params: Promise.resolve({ id: handoutChat.id }) },
		);
		assert.equal(routeRes.status, 200);
		const routeMd = await routeRes.text();
		assert.match(routeMd, /#### Figure: Carried-over slope/);
		assert.match(routeMd, /#### Animated Illustration: Oscillation/);
	});
});
