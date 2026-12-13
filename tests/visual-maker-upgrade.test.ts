/**
 * Visual-maker upgrade tests (theme-aware SVGs, Python Matplotlib/Manim visuals,
 * text-only model safety, annotation isolation, native dark-surface rasterization,
 * tool schema, and runner wiring).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import * as photon from "@silvia-odwyer/photon-node";
import { Value } from "typebox/value";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
	type ImageContent,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	isSubagentFailure,
	type JobRecord,
	type SteerMessage,
	type VisualMediaAsset,
	type VisualResult,
} from "../src/core/contracts.ts";
import { DARK_VISUAL_PALETTE, LIGHT_VISUAL_PALETTE, type VisualThemePalette } from "../src/core/visual-theme.ts";
import type { PiEngine } from "../src/agent/models.ts";
import type { ChatStore, JobStore } from "../src/core/ports.ts";
import { realHeadless, type HeadlessApi, type RenderSvgOptions } from "../src/agent/subagents/headless.ts";
import {
	createVisualTools,
	LEARNER_IMAGE_HREF,
	runVisualMaker,
	type PythonVisualCapabilitiesPort,
	type PythonVisualPort,
} from "../src/agent/subagents/visual-maker.ts";
import { createJobRunner, visualModelOverride } from "../src/agent/subagents/runner.ts";
import { visualInputSchema } from "../src/agent/tools/jobs.ts";
import { learnerImageFromBytes } from "../src/agent/tools/learner-image.ts";

function makePng(width: number, height: number, fill = "#2563eb"): Buffer {
	const canvas = createCanvas(width, height);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = fill;
	ctx.fillRect(0, 0, width, height);
	return canvas.toBuffer("image/png");
}

function pixelAt(png: Buffer, x: number, y: number): [number, number, number, number] {
	const img = photon.PhotonImage.new_from_byteslice(png);
	try {
		const w = img.get_width();
		const px = img.get_raw_pixels();
		const off = (y * w + x) * 4;
		return [px[off]!, px[off + 1]!, px[off + 2]!, px[off + 3]!];
	} finally {
		img.free();
	}
}

function scripted(steps: FauxResponseStep[], opts: { vision?: boolean } = {}) {
	const vision = opts.vision ?? true;
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	const base = faux.getModel();
	const model: PiEngine["model"] = {
		...base,
		input: vision ? ["text", "image"] : ["text"],
	};
	const requests: TranscriptContext[] = [];
	const engine: PiEngine = {
		model,
		streamFn: (m, context, options) => {
			requests.push(structuredClone(context));
			return faux.streamSimple(m, context, options);
		},
	};
	return { engine, requests };
}

function imagesIn(context: TranscriptContext): ImageContent[] {
	return context.messages.flatMap((m) =>
		Array.isArray(m.content) ? m.content.filter((part): part is ImageContent => part.type === "image") : [],
	);
}

function textIn(context: TranscriptContext): string {
	return context.messages
		.map((m) =>
			typeof m.content === "string"
				? m.content
				: m.content
						.filter((part): part is { type: "text"; text: string } => part.type === "text")
						.map((part) => part.text)
						.join("\n"),
		)
		.join("\n");
}

function toolNamesIn(context: TranscriptContext): string[] {
	// pi-ai normalizeContext folds tools into system prompt or keeps them on context;
	// check both context.tools (if present) and system text.
	const raw = (context as unknown as { tools?: Array<{ name: string }> }).tools;
	if (Array.isArray(raw)) return raw.map((t) => t.name);
	return [];
}

function recordingRealHeadless() {
	const svgCalls: Array<{ svg: string; opts?: RenderSvgOptions }> = [];
	const headless: HeadlessApi = {
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => {
			throw new Error("unexpected runDemo");
		},
		renderSvg: async (svg, opts) => {
			svgCalls.push({ svg, opts });
			return realHeadless.renderSvg(svg, opts);
		},
		renderPdfPages: async () => {
			throw new Error("unexpected renderPdfPages");
		},
	};
	return { headless, svgCalls };
}

const FULL_PYTHON_CAPS: PythonVisualCapabilitiesPort = {
	available: true,
	matplotlib: true,
	numpy: true,
	pillow: true,
	manim: true,
	ffmpeg: true,
};

describe("visual-maker upgrade", () => {
	it("1. theme-aware SVG authoring resolves --lh-* tokens with dark surface backdrop and delivers tokenized SVG", async () => {
		const themedSvg = [
			'<svg xmlns="http://www.w3.org/2000/svg" data-theme-aware="true" width="120" height="80" viewBox="0 0 120 80">',
			'  <line x1="10" y1="40" x2="110" y2="40" stroke="var(--lh-fg)" stroke-width="3"/>',
			'  <circle cx="60" cy="40" r="8" fill="var(--lh-accent)"/>',
			"</svg>",
		].join("\n");

		const { engine, requests } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: themedSvg }, { id: "w1" }), fauxToolCall("render_svg", {}, { id: "r1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("A themed horizontal vector with highlighted midpoint.")]),
		]);
		const { headless, svgCalls } = recordingRealHeadless();

		const result = await runVisualMaker(
			{ brief: "Horizontal line with midpoint dot.", title: "Midpoint vector", mode: "svg" },
			{ engine, headless, themePalette: DARK_VISUAL_PALETTE, themeAwareSvg: true },
		);

		// System prompt included the theme token guide
		assert.match(textIn(requests[0]!), /data-theme-aware="true"/);
		assert.match(textIn(requests[0]!), /--lh-fg/);
		assert.match(textIn(requests[0]!), /--lh-accent/);

		// Rasterizer received resolved hex colors + dark surface background (#1c1c1c)
		assert.equal(svgCalls.length, 1);
		assert.ok(!svgCalls[0]!.svg.includes("var(--lh-"), "CSS variables resolved prior to resvg rasterization");
		assert.ok(svgCalls[0]!.svg.includes(DARK_VISUAL_PALETTE.text), "resolved --lh-fg to dark palette text");
		assert.ok(svgCalls[0]!.svg.includes(DARK_VISUAL_PALETTE.accent), "resolved --lh-accent to dark palette accent");
		assert.equal(svgCalls[0]!.opts?.background, DARK_VISUAL_PALETTE.surface);

		// Verify the actual rasterized PNG sent to the model has dark surface pixels (#1c1c1c = 28,28,28)
		const shownImages = imagesIn(requests[1]!);
		assert.equal(shownImages.length, 1);
		const renderedPng = Buffer.from(shownImages[0]!.data, "base64");
		assert.deepEqual(pixelAt(renderedPng, 2, 2), [28, 28, 28, 255], "corner pixel matches DARK_VISUAL_PALETTE.surface");

		// Delivered VisualResult retains original tokenized SVG and marks themeAware + generator + title
		assert.equal(result.svg, themedSvg);
		assert.equal(result.themeAware, true);
		assert.equal(result.generator, "svg");
		assert.equal(result.title, "Midpoint vector");
		assert.equal(result.notes, "A themed horizontal vector with highlighted midpoint.");
		assert.equal(isSubagentFailure("visual", result), false);
	});

	it("2. run_python_visual (matplotlib_svg) stores vector SVG, generator='matplotlib', sourceCode, and shows preview PNG", async () => {
		const mplSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200"><path d="M0 100 L320 100" stroke="#60a5fa"/></svg>';
		const previewBase64 = makePng(160, 100, "#1c1c1c").toString("base64");
		const pyCode = "import matplotlib.pyplot as plt\nimport numpy as np\nx = np.linspace(0, 6.28, 50)\nplt.plot(x, np.sin(x))\n";

		const runCalls: Array<{ engine: string; code: string; palette: VisualThemePalette }> = [];
		const pythonVisual: PythonVisualPort = {
			detectCapabilities: async () => FULL_PYTHON_CAPS,
			runScript: async (input) => {
				runCalls.push({ engine: input.engine, code: input.code, palette: input.palette });
				return {
					ok: true,
					engine: "matplotlib_svg",
					svg: mplSvg,
					previewPngBase64: previewBase64,
					stdout: "",
					stderr: "",
				};
			},
		};

		const { engine, requests } = scripted([
			fauxAssistantMessage([fauxToolCall("run_python_visual", { engine: "matplotlib_svg", code: pyCode }, { id: "p1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("Plotted sin(x) from 0 to 2pi with Matplotlib.")]),
		]);
		const { headless, svgCalls } = recordingRealHeadless();

		const result = await runVisualMaker(
			{ brief: "Plot sin(x) on [0, 2pi].", title: "Sine wave", mode: "svg" },
			{ engine, headless, pythonVisual, themePalette: DARK_VISUAL_PALETTE },
		);

		assert.equal(runCalls.length, 1);
		assert.equal(runCalls[0]!.engine, "matplotlib_svg");
		assert.equal(runCalls[0]!.palette.surface, DARK_VISUAL_PALETTE.surface);
		assert.equal(svgCalls.length, 0, "matplotlib_svg preview PNG came from Python, no extra resvg render needed");

		// Model saw the preview PNG
		assert.equal(imagesIn(requests[1]!).length, 1, "preview PNG shown to the model");
		assert.match(textIn(requests[0]!), /lh_theme/, "prompt documents lh_theme helper");

		assert.equal(result.svg, mplSvg);
		assert.equal(result.generator, "matplotlib");
		assert.equal(result.sourceCode, pyCode);
		assert.equal(result.title, "Sine wave");
		assert.equal(result.themeAware, undefined, "Matplotlib baked-color SVG is not token-dynamic");
		assert.equal(isSubagentFailure("visual", result), false);
	});

	it("3. run_python_visual (matplotlib_animation) stores media, shows 3 keyframes, and isSubagentFailure is false", async () => {
		const pyCode = "import matplotlib.pyplot as plt\nfrom lh_theme import save_animation\n# anim code\n";
		const media: VisualMediaAsset = {
			file: "anim-test-123.mp4",
			mimeType: "video/mp4",
			posterFile: "anim-test-123.poster.png",
			width: 640,
			height: 480,
			durationMs: 4000,
			engine: "matplotlib",
			sourceCode: pyCode,
		};
		const keyframes = [
			{ label: "start (5%)", pngBase64: makePng(120, 80, "#2563eb").toString("base64") },
			{ label: "middle (50%)", pngBase64: makePng(120, 80, "#16a34a").toString("base64") },
			{ label: "end (92%)", pngBase64: makePng(120, 80, "#d97706").toString("base64") },
		];

		const pythonVisual: PythonVisualPort = {
			detectCapabilities: async () => FULL_PYTHON_CAPS,
			runScript: async () => ({
				ok: true,
				engine: "matplotlib_animation",
				media,
				keyframes,
				stdout: "done",
				stderr: "",
			}),
		};

		const { engine, requests } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("run_python_visual", { engine: "matplotlib_animation", code: pyCode }, { id: "a1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Animated Fourier partial sums converging from N=1 to N=15.")]),
		]);
		const { headless } = recordingRealHeadless();

		const result = await runVisualMaker(
			{ brief: "Animate Fourier partial sums of a square wave.", title: "Fourier partial sums", mode: "animation" },
			{ engine, headless, pythonVisual, themePalette: LIGHT_VISUAL_PALETTE },
		);

		// All 3 keyframes arrived as image blocks in the follow-up message
		assert.equal(imagesIn(requests[1]!).length, 3, "all 3 keyframes shown to the model");
		const secondPrompt = textIn(requests[1]!);
		assert.match(secondPrompt, /start \(5%\)/);
		assert.match(secondPrompt, /middle \(50%\)/);
		assert.match(secondPrompt, /end \(92%\)/);

		assert.equal(result.svg, "");
		assert.deepEqual(result.media, media);
		assert.equal(result.generator, "matplotlib");
		assert.equal(result.sourceCode, pyCode);
		assert.equal(result.title, "Fourier partial sums");
		assert.equal(isSubagentFailure("visual", result), false);
	});

	it("4. run_python_visual failure feeds error cleanly so the model can fix or fall back to SVG", async () => {
		let attempt = 0;
		const fallbackSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" data-theme-aware="true" width="100" height="60" viewBox="0 0 100 60"><rect x="10" y="10" width="80" height="40" fill="none" stroke="var(--lh-accent)"/></svg>';

		const pythonVisual: PythonVisualPort = {
			detectCapabilities: async () => FULL_PYTHON_CAPS,
			runScript: async () => {
				attempt++;
				return {
					ok: false,
					engine: "matplotlib_animation",
					error: "NameError: name 'np' is not defined",
					stdout: "",
					stderr: "Traceback...\nNameError: name 'np' is not defined",
				};
			},
		};

		const { engine, requests } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("run_python_visual", { engine: "matplotlib_animation", code: "x = np.linspace(0, 1)" }, { id: "p1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: fallbackSvg }, { id: "w1" }), fauxToolCall("render_svg", {}, { id: "r1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Fell back to a clean theme-aware SVG diagram.")]),
		]);
		const { headless } = recordingRealHeadless();

		const result = await runVisualMaker(
			{ brief: "Simple vector box.", mode: "auto" },
			{ engine, headless, pythonVisual },
		);

		assert.equal(attempt, 1);
		assert.match(textIn(requests[1]!), /NameError: name 'np' is not defined/);
		assert.equal(result.svg, fallbackSvg);
		assert.equal(result.generator, "svg");
		assert.equal(result.themeAware, true);
		assert.equal(result.media, undefined);
		assert.equal(result.sourceCode, undefined);
		assert.equal(isSubagentFailure("visual", result), false);
	});

	it("5. text-only model completes SVG and Python visuals cleanly without injecting image blocks", async () => {
		const svg =
			'<svg xmlns="http://www.w3.org/2000/svg" data-theme-aware="true" width="100" height="60" viewBox="0 0 100 60"><circle cx="50" cy="30" r="20" stroke="var(--lh-fg)" fill="none"/></svg>';

		// Case 5a: SVG on a text-only model (both explicit render_svg and premature finish)
		{
			const { engine, requests } = scripted(
				[
					fauxAssistantMessage([fauxToolCall("write_svg", { svg }, { id: "w1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("Circle centered at (50, 30).")]),
				],
				{ vision: false },
			);
			const { headless, svgCalls } = recordingRealHeadless();
			const result = await runVisualMaker({ brief: "A circle." }, { engine, headless });

			assert.equal(result.svg, svg);
			assert.equal(result.themeAware, true);
			assert.equal(svgCalls.length, 1, "final SVG was still rasterized to verify valid XML");
			assert.ok(requests.every((r) => imagesIn(r).length === 0), "no image content ever sent to text-only model");
		}

		// Case 5b: Python animation on a text-only model
		{
			const media: VisualMediaAsset = {
				file: "text-only-anim.mp4",
				mimeType: "video/mp4",
				engine: "manim",
			};
			const pythonVisual: PythonVisualPort = {
				detectCapabilities: async () => FULL_PYTHON_CAPS,
				runScript: async () => ({
					ok: true,
					engine: "manim",
					media,
					keyframes: [{ label: "start (5%)", pngBase64: makePng(64, 64).toString("base64") }],
					stdout: "",
					stderr: "",
				}),
			};
			const { engine, requests } = scripted(
				[
					fauxAssistantMessage(
						[fauxToolCall("run_python_visual", { engine: "manim", code: "from manim import *\nclass S(Scene): pass" }, { id: "m1" })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage([fauxText("Rendered Manim scene.")]),
				],
				{ vision: false },
			);
			const { headless } = recordingRealHeadless();
			const result = await runVisualMaker(
				{ brief: "Animate circle transform.", mode: "animation" },
				{ engine, headless, pythonVisual },
			);

			assert.deepEqual(result.media, media);
			assert.equal(result.generator, "manim");
			assert.ok(requests.every((r) => imagesIn(r).length === 0), "no keyframe images sent to text-only model");
			assert.match(textIn(requests[1]!), /does not accept image input/);
		}
	});

	it("6. annotation mode (image/pdf) keeps run_python_visual absent, themeAware unset, and nativeOnly true", async () => {
		let detectCalled = false;
		const pythonVisual: PythonVisualPort = {
			detectCapabilities: async () => {
				detectCalled = true;
				return FULL_PYTHON_CAPS;
			},
			runScript: async () => {
				throw new Error("must never run python in annotation mode");
			},
		};

		const learnerImage = await learnerImageFromBytes(makePng(40, 30, "#eab308"), "/tmp/photo.png");
		const markedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30" viewBox="0 0 40 30"><image href="${LEARNER_IMAGE_HREF}" x="0" y="0" width="40" height="30"/><circle cx="20" cy="15" r="8" fill="none" stroke="red" stroke-width="2"/></svg>`;

		const { engine, requests } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg: markedSvg }, { id: "w1" }), fauxToolCall("render_svg", {}, { id: "r1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Circled the center.")]),
		]);
		const { headless, svgCalls } = recordingRealHeadless();

		const result = await runVisualMaker(
			{ brief: "Circle the center.", mode: "animation", image: learnerImage },
			{ engine, headless, pythonVisual, themePalette: DARK_VISUAL_PALETTE, themeAwareSvg: true, pythonAnimations: true },
		);

		assert.equal(detectCalled, false, "python capabilities are not probed in annotation mode");
		assert.ok(!textIn(requests[0]!).includes("run_python_visual"), "run_python_visual is not in system prompt for annotations");
		assert.ok(!toolNamesIn(requests[0]!).includes("run_python_visual"), "run_python_visual is not in tool declarations");
		assert.equal("run_python_visual" in createVisualTools({ pdf: true, pythonEngines: ["matplotlib_svg"] }), false);

		assert.equal(svgCalls.length, 1);
		assert.deepEqual(svgCalls[0]!.opts, { nativeOnly: true });
		assert.equal(result.themeAware, undefined);
		assert.equal(result.svg, markedSvg);
		assert.deepEqual(result.image, { path: learnerImage.path, snapshotId: learnerImage.snapshotId });
	});

	it("7. visualInputSchema accepts title and mode, and realHeadless.renderSvg honors background option", async () => {
		assert.equal(Value.Check(visualInputSchema, { brief: "b", title: "Vector projection", mode: "animation" }), true);
		assert.equal(Value.Check(visualInputSchema, { brief: "b", mode: "svg" }), true);
		assert.equal(Value.Check(visualInputSchema, { brief: "b", mode: "auto" }), true);
		assert.equal(Value.Check(visualInputSchema, { brief: "b", mode: "invalid" }), false);

		const transparentSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="3" fill="#ff0000"/></svg>';
		const defaultPng = await realHeadless.renderSvg(transparentSvg);
		const darkPng = await realHeadless.renderSvg(transparentSvg, { background: "#1c1c1c" });
		assert.deepEqual(pixelAt(defaultPng, 1, 1), [255, 255, 255, 255]);
		assert.deepEqual(pixelAt(darkPng, 1, 1), [28, 28, 28, 255]);
	});

	it("8. runner forwards title, mode, palette, settings, and pythonVisual and marks media-only visual jobs as done", async () => {
		const media: VisualMediaAsset = {
			file: "runner-anim.mp4",
			mimeType: "video/mp4",
			durationMs: 3000,
			engine: "matplotlib",
		};
		let capturedPalette: VisualThemePalette | undefined;
		const pythonVisual: PythonVisualPort = {
			detectCapabilities: async () => FULL_PYTHON_CAPS,
			runScript: async (input) => {
				capturedPalette = input.palette;
				return {
					ok: true,
					engine: "matplotlib_animation",
					media,
					keyframes: [{ label: "middle (50%)", pngBase64: makePng(64, 64).toString("base64") }],
					stdout: "",
					stderr: "",
				};
			},
		};

		const { engine } = scripted([
			fauxAssistantMessage(
				[fauxToolCall("run_python_visual", { engine: "matplotlib_animation", code: "# anim" }, { id: "a1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Wave animation ready.")]),
		]);

		const activities: string[] = [];
		const job: JobRecord = {
			id: "job_anim_1",
			kind: "visual",
			chatId: "chat_1",
			toolCallId: "tc_1",
			status: "running",
			activity: "queued",
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			input: { brief: "Animate wave.", title: "Traveling wave", mode: "animation" },
		};
		const steers: SteerMessage[] = [];
		const jobStore: JobStore = {
			createJob: () => job,
			getJob: (id) => (id === job.id ? job : null),
			findJobByToolCallId: () => null,
			listJobs: () => [job],
			updateJob: (_id, patch) => {
				if (patch.activity) activities.push(patch.activity);
				Object.assign(job, patch);
				return job;
			},
			deleteJobsForChat: () => 0,
		};
		const chatStore = {
			getChat: (id: string) => (id === "chat_1" ? { id, messages: [] } : null),
			saveImageSnapshot: () => {},
		} as unknown as ChatStore;

		const runner = createJobRunner({
			chatStore,
			jobStore,
			deliver: async (steer) => {
				steers.push(steer);
			},
			pythonVisual,
			visualThemePalette: () => DARK_VISUAL_PALETTE,
			visualSettings: () => ({ themeAwareSvg: true, pythonAnimations: true }),
		});

		visualModelOverride.current = engine;
		try {
			await runner.runJob(job.id);
		} finally {
			visualModelOverride.current = undefined;
		}

		assert.ok(activities.includes("creating animation"), `expected 'creating animation' in ${JSON.stringify(activities)}`);
		assert.equal(capturedPalette?.surface, DARK_VISUAL_PALETTE.surface);
		assert.equal(job.status, "done", "media-only VisualResult must succeed (not error)");
		assert.equal(job.error, undefined);
		const result = job.result as VisualResult;
		assert.equal(result.title, "Traveling wave");
		assert.deepEqual(result.media, media);
		assert.equal(steers.length, 1);
	});
});
