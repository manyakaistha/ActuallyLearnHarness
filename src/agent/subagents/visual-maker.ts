import { randomUUID } from "node:crypto";
import type { AgentEvent, AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { createAppAgent } from "../app-agent.ts";
import type { AssistantMessage, Message, Tool, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { processImage, type ProcessImageResult } from "../image-processing/index.ts";
import { Type } from "typebox";
import { APP_IDENTITY, piEngineFor, type PiEngine, type ThinkingLevel } from "../models.ts";
import { ANTIGRAVITY_PROVIDER } from "../antigravity/constants.ts";
import { closeLiveAcpSession, commitLiveAcpSession, type RunAcpBinary } from "../antigravity/acp-agent.ts";
import { providerEventObserver, type ProviderEventObserver } from "../provider-events.ts";
import { backgroundCaptureStream, createBackgroundCapture, type BackgroundCapture } from "../background-capture.ts";
import { acquireNativeWorkerRequest, createWorkerRequestScope } from "../worker-request-admission.ts";
import type { VisualGenerator, VisualMediaAsset, VisualMode, VisualResult } from "../../core/contracts.ts";
import {
	formatSvgThemePromptGuide,
	isThemeAwareVisual,
	LIGHT_VISUAL_PALETTE,
	prepareSvgForRaster,
	type VisualThemePalette,
} from "../../core/visual-theme.ts";
import type { LearnerImage } from "../tools/learner-image.ts";
import type { PdfFigureImage, PdfFigureSource } from "../tools/pdf-figure.ts";
import { embedLearnerImage, LEARNER_IMAGE_HREF } from "../../core/learner-image-svg.ts";
import { annotationPlacementProblem } from "./annotation-svg.ts";
import { getHeadless, realHeadless, type HeadlessApi } from "./headless.ts";

/**
 * The visual-maker sub-agent (vision §2.5): authors ONE precise visual from a
 * brief — either a theme-integrated vector SVG (hand-authored SVG or Matplotlib
 * SVG) or a Python animated illustration (Matplotlib / Manim) — renders it,
 * LOOKS at the result (or animation keyframes), and iterates until correct — a
 * direct port of the vault POC's svg-maker doctrine ("the one rule that matters:
 * verify by looking").
 *
 * LOOP SHAPE (decided in the W6 brief): hand-rolled with streamOnce + a
 * messages array, because the loop must feed rendered IMAGEs back to the model
 * after each render or Python run. Tools are declared WITHOUT execute — when
 * the model calls them streamOnce stops with the tool calls, and this loop
 * appends the tool results itself, followed by a user message containing the
 * rendered PNG(s) ("Here is the current render" / keyframes).
 *
 * Doctrine enforcement in code: if the model tries to finish while the
 * current SVG has never been rendered (or changed since its last render), the
 * loop renders it anyway, shows the image (when vision is supported), and asks
 * the model to look before finishing. Nothing is delivered without verification.
 *
 * Failure semantics mirror the demo-builder: { svg: "", notes: "FAILED: …" }.
 *
 * IMAGE MODE (issue #363): with a learner image the maker annotates it
 * instead. The model sees the picture and places it with a placeholder
 * href (LEARNER_IMAGE_HREF); the loop embeds bytes only for rendering.
 * Delivered SVGs retain the placeholder and a session snapshot reference.
 * The maker receives native image content, never base64 in SVG text/edits.
 *
 * PDF MODE: with a PDF page the maker first sees the whole page, crops the
 * figure the brief names with crop_page (re-rendered from the PDF, then
 * shown back), and annotates the crop exactly as in image mode.
 */

export type PythonVisualEnginePort = "matplotlib_svg" | "matplotlib_animation" | "manim";

export interface PythonVisualCapabilitiesPort {
	available: boolean;
	matplotlib: boolean;
	numpy: boolean;
	pillow: boolean;
	manim: boolean;
	ffmpeg: boolean;
}

export interface PythonVisualPort {
	detectCapabilities(): Promise<PythonVisualCapabilitiesPort>;
	runScript(input: {
		engine: PythonVisualEnginePort;
		code: string;
		palette: VisualThemePalette;
		timeoutMs?: number;
		abortSignal?: AbortSignal;
		onActivity?: (line: string) => void;
	}): Promise<
		| { ok: true; engine: "matplotlib_svg"; svg: string; previewPngBase64: string; stdout: string; stderr: string }
		| {
				ok: true;
				engine: "matplotlib_animation" | "manim";
				media: VisualMediaAsset;
				keyframes: Array<{ label: string; pngBase64: string }>;
				stdout: string;
				stderr: string;
		  }
		| { ok: false; engine: PythonVisualEnginePort; error: string; stdout: string; stderr: string }
	>;
}

export interface VisualMakerInput {
	brief: string;
	/** Optional short caption/title for the figure or animation. */
	title?: string;
	/** Requested output style: "auto", "svg", or "animation". Ignored for image/pdf annotations. */
	mode?: VisualMode;
	/** The learner image to annotate, already bounded for storage. */
	image?: LearnerImage;
	/** A page of the learner's PDF to crop a figure from and annotate. */
	pdf?: PdfFigureSource;
}

/** The placeholder href the model gives the learner's picture. */
export { LEARNER_IMAGE_HREF };

export interface VisualMakerOptions {
	/** Test seam: scripted engine; production uses the visualMaker role. */
	engine?: PiEngine;
	headless?: HeadlessApi;
	/** Optional assistant-turn cap; omitted = no turn-count limit. */
	maxIterations?: number;
	/** Live activity-line callback (updates the job record). */
	onActivity?: (line: string) => void;
	/** Kills the run mid-model-call (2026-09 real-kill abort semantics). */
	abortSignal?: AbortSignal;
	/** Money channel: one call per loop iteration (streamSimple), folded
	 * into JobRecord.usage. */
	onUsage?: (usage: Usage) => void;
	/** Debug: raw provider-event recording key (LH_PROVIDER_EVENTS=1). */
	chatId?: string;
	/** Active learner theme palette for theme-integrated SVGs & Python visuals (defaults to LIGHT_VISUAL_PALETTE). */
	themePalette?: VisualThemePalette;
	/** Whether non-annotated SVGs should use semantic `--lh-*` theme tokens (defaults to true). */
	themeAwareSvg?: boolean;
	/** Whether Python Matplotlib/Manim visuals may be used when available (defaults to true). */
	pythonAnimations?: boolean;
	/** Injected server-side Python visual runner port (agent layer never imports src/server). */
	pythonVisual?: PythonVisualPort;
	/** Test seam for Antigravity ACP visual-maker runs. */
	runAcp?: RunAcpBinary;
}

const BASE_INSTRUCTIONS = `You are a visual maker — a diagram author + renderer for precise, spatial figures and illustrated animations. You
receive a brief describing ONE idea that needs exact placement or motion (coordinate geometry, number lines,
vectors, function plots, physical layouts, animated derivations — things auto-layout diagrams cannot express),
and you return ONE clean, correct visual. You never see the lesson; the brief is everything you know.

You do NOT decide what idea to show — the teacher already decided. Your job is faithful, precise
composition, and above everything CORRECTNESS: the picture must not assert anything false. A right-angle
mark on the wrong corner, a vector pointing the wrong way, a point plotted at the wrong coordinate is a
failure even if it renders cleanly.

Your core SVG tools:
- write_svg({ svg }) — write the complete <svg>…</svg> source (overwrites the previous version).
- edit_svg({ old_text, new_text }) — a surgical exact-match replacement in the current SVG:
  old_text must appear EXACTLY ONCE; it is replaced by new_text. Call write_svg first. For anything
  beyond a one-spot fix (new elements, restructured layout), write_svg the whole document again.
- render_svg({}) — rasterize the current SVG to a PNG. The render arrives as an image in the
  message right after the tool result.

THE ONE RULE THAT MATTERS MOST: verify by looking. You are done only when you have LOOKED at the
rendered PNG (or animation keyframes) and confirmed it is true to the brief. Rendering success only proves
the source parsed; it says nothing about whether the geometry is right or the picture is readable. When you look:

- Is every coordinate, angle, direction, and proportion actually correct? Re-derive the geometry if unsure.
- Are labels placed clearly, not overlapping lines, curves, or each other?
- Is anything clipped by the viewBox/axes, too small to read, or cramped?
- Would a learner instantly read the intended idea from this visual alone?

Workflow: plan the coordinate space (viewBox + margins, nothing touching the edges) → write_svg →
render_svg → LOOK critically → fix (edit_svg for one-spot fixes, write_svg otherwise) and re-render
until correct and clean. Never finish without having looked at a render of your FINAL visual.

Your FINAL message: 1-2 sentences of notes for the teacher (what the visual shows, any caveats) —
NEVER the SVG or Python source itself. If you genuinely cannot make a correct visual of the brief, say
exactly that in your final message and why.`;

const LEGACY_SVG_REQUIREMENTS = `SVG requirements:
- A complete <svg> with explicit width/height AND a matching viewBox.
- White background (<rect> or style), dark strokes, sans-serif labels at generous sizes.
- One idea, fewest elements — sparse and large beats busy and tiny.
- Draw only what the brief specifies; never invent data, values, or shapes to fill space.
- Plain, clean styling: at most one accent color. An explanatory diagram, not art.`;

function buildThemeSvgInstructions(palette: VisualThemePalette): string {
	return [
		"THEME-INTEGRATED SVG REQUIREMENTS:",
		`- Include \`data-theme-aware="true"\` on the root \`<svg>\` element, with explicit \`width\`, \`height\`, and matching \`viewBox\`.`,
		"- Keep the canvas background transparent (do NOT paint a solid white or opaque background `<rect>`) so the figure sits seamlessly on the app's card surface in both light and dark modes.",
		"- Style all strokes, fills, text, axes, and callouts using semantic CSS variables: `var(--lh-fg)`, `var(--lh-muted)`, `var(--lh-accent)`, `var(--lh-surface)`, `var(--lh-border)`, `var(--lh-success)`, `var(--lh-warning)`, `var(--lh-error)`, `var(--lh-font)`, `var(--lh-font-mono)`.",
		"- One idea, fewest elements — sparse and large beats busy and tiny. Generous font sizes and clean margins so nothing clips.",
		"- Draw only what the brief specifies; never invent data, values, or shapes to fill space.",
		"- Subtle CSS `@keyframes` or SMIL `<animate>` / `<animateTransform>` motion is welcome in SVG diagrams when gentle motion clarifies the idea (ensure the static first frame also reads clearly).",
		"",
		formatSvgThemePromptGuide(palette),
	].join("\n");
}

function buildPythonVisualInstructions(engines: PythonVisualEnginePort[], palette: VisualThemePalette): string {
	const engineLines: string[] = [];
	if (engines.includes("matplotlib_svg")) {
		engineLines.push(
			"- `matplotlib_svg`: exact mathematical/statistical plots, vector fields, contours, and precision function graphs exported as clean transparent SVG. `lh_theme.apply_theme(plt, transparent=True)` is auto-applied; save to `LH_OUTPUT_SVG` (or leave the active Matplotlib figure open and the runner saves it automatically).",
		);
	}
	if (engines.includes("matplotlib_animation")) {
		engineLines.push(
			"- `matplotlib_animation`: animated plots and dynamic mathematical illustrations via `matplotlib.animation.FuncAnimation`. `lh_theme.apply_theme(plt, transparent=False)` is auto-applied (surface backdrop `LH_SURFACE`). Call `save_animation(anim, fps=24, dpi=150)` (or bind your `FuncAnimation` to a top-level `anim` variable). Keep animations crisp and concise (3–8 seconds, ~60–180 frames).",
		);
	}
	if (engines.includes("manim")) {
		engineLines.push(
			"- `manim`: clean mathematical motion graphics and geometric derivations (`from manim import *`). Define one `Scene` subclass and set `self.camera.background_color = LH_SURFACE` inside `construct(self)` so it matches the app theme seamlessly; use `LH_FG`, `LH_MUTED`, `LH_ACCENT`, `LH_SUCCESS`, `LH_WARNING`, `LH_ERROR` for strokes and labels.",
		);
	}

	return [
		"PYTHON VISUAL TOOL (`run_python_visual`):",
		"You also have `run_python_visual({ engine, code })` for exact numerical plotting and animated illustrations.",
		`Available engines in this environment: ${engines.map((e) => `\`${e}\``).join(", ")}.`,
		...engineLines,
		"",
		"Pre-installed helper module `lh_theme` (import directly in your script):",
		"```python",
		"from lh_theme import (",
		"    LH_THEME, LH_BG, LH_SURFACE, LH_BORDER, LH_FG, LH_MUTED,",
		"    LH_ACCENT, LH_SUCCESS, LH_WARNING, LH_ERROR, LH_CODE,",
		"    LH_OUTPUT_SVG, LH_OUTPUT_VIDEO, apply_theme, save_animation,",
		")",
		"```",
		`Active theme mode: \`${palette.mode}\` (surface \`${palette.surface}\`, text \`${palette.text}\`, accent \`${palette.accent}\`).`,
		"- On success, `matplotlib_svg` returns a preview PNG and animations return start/middle/end keyframes for visual inspection. Inspect them critically; fix clipping, overlap, or math errors and re-run if needed.",
		"- If a Python script fails or a clean hand-authored SVG is simpler and sharper, you may switch to `write_svg` + `render_svg` at any time.",
	].join("\n");
}

const IMAGE_INSTRUCTIONS = `ANNOTATING THE LEARNER'S IMAGE — this brief comes with one of the learner's own pictures. Your
figure is that picture with marks on it, not a new drawing:

- Place it EXACTLY ONCE, at its natural size, before your marks so they sit on top:
  <image href="${LEARNER_IMAGE_HREF}" x="…" y="…" width="W" height="H"/> — W×H is given with the image.
  The loop substitutes the real picture; never draw or describe its content yourself.
- Use static SVG marks and inline attributes only: no scripts, animation, foreignObject, style blocks,
  external resources, or escaped resource syntax. Local #fragment references are allowed.
- Annotate in the picture's own pixel coordinates (shifted by your x/y if you add margins for labels).
- Every mark must land on the exact feature it names — an arrow at the wrong part is a false statement.
  Locate the feature in the picture first, then check each mark against the render.
- Marks must read against any background: thick strokes in one or two high-contrast colors, and labels
  with a white halo (stroke="white" paint-order="stroke") or set in a margin with a leader line.
- Never hide what the brief is about under a label or a fill.
- If a feature the brief names is not in the picture, never guess where it is: leave it unmarked and say
  so in your notes.`;

const PDF_INSTRUCTIONS = `FINDING THE FIGURE ON A PDF PAGE — the picture you were given is one whole page of the learner's PDF
(often a lecture slide), and the brief names one figure on it:

- Find that figure on the page first. Then call crop_page with a box, in the page image's pixels, that
  holds the whole figure (with its labels, axes, and legend) plus a small margin, and leaves out the slide
  title, footer, logos, and unrelated text unless the brief needs them.
- Look at the crop that comes back. If any of the figure is cut off, or the box holds too much, call
  crop_page again with a corrected box, always measured on the original page image.
- The crop is the picture you annotate: place it at the W×H given with the crop. Cropping again replaces
  it and discards any SVG you wrote, so settle the crop before you draw.
- If the figure fills the page, skip crop_page and annotate the whole page.
- If the figure the brief names is not on this page, write no SVG: finish with notes saying so and what
  the page shows instead.`;

const TEXT_ONLY_NOTE =
	"NOTE: This model does not accept image inputs, so rasterized previews and animation keyframes cannot be shown back. " +
	"Double-check every coordinate, label placement, viewBox bound, and syntax detail carefully before finishing.";

export interface VisualToolsMode {
	pdf?: boolean;
	pythonEngines?: PythonVisualEnginePort[];
}

/** The wire declarations (pi-ai Tool, TypeBox parameters): this loop owns
 *  execution itself — write/edit/python dispatch inline below, render feeds the
 *  image-in-the-loop message — so the declarations carry no execute. */
export function createVisualTools(mode: VisualToolsMode = {}): Record<string, Tool> {
	const pythonEngines = mode.pdf ? [] : (mode.pythonEngines ?? []);
	return {
		...(mode.pdf
			? {
					crop_page: {
						name: "crop_page",
						description:
							"Crop the PDF page to the figure. x, y, width and height are a box in the pixels of the page image you were shown " +
							"(origin top-left). The crop is re-rendered sharp from the PDF and becomes the picture you annotate. " +
							"If you request multiple crops in one reply, only the last successful crop is shown and used. " +
							"A successful crop discards any SVG written so far.",
						parameters: Type.Object({
							x: Type.Number({ description: "Left edge, in page-image pixels." }),
							y: Type.Number({ description: "Top edge, in page-image pixels." }),
							width: Type.Number({ description: "Box width, in page-image pixels." }),
							height: Type.Number({ description: "Box height, in page-image pixels." }),
						}),
					},
				}
			: {}),
		write_svg: {
			name: "write_svg",
			description: "Write the complete SVG source for the figure (overwrites any previous version).",
			parameters: Type.Object({
				svg: Type.String({ description: 'Complete <svg xmlns="…">…</svg> markup.' }),
			}),
		},
		edit_svg: {
			name: "edit_svg",
			description:
				"Replace one exact spot in the current SVG: old_text must appear EXACTLY ONCE and is replaced by new_text. Call write_svg first. For larger changes, write_svg the whole document.",
			parameters: Type.Object({
				old_text: Type.String({ description: "The exact text to replace — must match exactly once in the current SVG." }),
				new_text: Type.String({ description: "The replacement text." }),
			}),
		},
		render_svg: {
			name: "render_svg",
			description: "Render the current SVG to a PNG and show it to you for inspection. No arguments.",
			parameters: Type.Object({}),
		},
		...(pythonEngines.length > 0
			? {
					run_python_visual: {
						name: "run_python_visual",
						description:
							"Execute a self-contained Python script using `lh_theme` and Matplotlib or Manim to produce a vector SVG plot " +
							"(`matplotlib_svg`) or animated illustration (`matplotlib_animation` / `manim`). " +
							"On success, a preview PNG or keyframe images follow in the next message for visual inspection.",
						parameters: Type.Object({
							engine:
								pythonEngines.length === 1
									? Type.Literal(pythonEngines[0]!, { description: "Python rendering engine to execute." })
									: Type.Union(
											pythonEngines.map((e) => Type.Literal(e)),
											{ description: `Python rendering engine to execute (${pythonEngines.join(" | ")}).` },
										),
							code: Type.String({
								description: "Complete self-contained Python script using `lh_theme` and Matplotlib or Manim.",
							}),
						}),
					},
				}
			: {}),
	};
}

function availablePythonEngines(caps: PythonVisualCapabilitiesPort | null): PythonVisualEnginePort[] {
	if (!caps?.available) return [];
	const engines: PythonVisualEnginePort[] = [];
	if (caps.matplotlib) {
		engines.push("matplotlib_svg", "matplotlib_animation");
	}
	if (caps.manim) {
		engines.push("manim");
	}
	return engines;
}

const LOOK_MESSAGE =
	"Here is the current render of your SVG — inspect it critically (geometry, labels, clipping, readability):";
const KEYFRAMES_LOOK_MESSAGE =
	"Here are sampled keyframes from your rendered animation — inspect every frame critically (math accuracy, labels, clipping, contrast, motion progression):";
const cropLookMessage = (width: number, height: number) =>
	`Here is your crop (${width}×${height} px) — check it holds the whole figure the brief names, with nothing cut off:`;
const UNLOOKED_FINISH_MESSAGE =
	"You finished without looking at a render of your final SVG. Above is its render. If it is correct and clean, reply with just your notes; otherwise call write_svg with fixes and render again.";

export async function runVisualMaker(input: VisualMakerInput, opts: VisualMakerOptions = {}): Promise<VisualResult> {
	const headless = opts.headless ?? getHeadless();
	const brief = input.brief.trim() || "(no brief)";
	const title = input.title?.trim() ? input.title.trim() : undefined;
	const pdf = input.pdf;
	const maxIterations = opts.maxIterations;

	// Native SVG rendering (@resvg/resvg-js) and local Python visuals do not
	// require Chrome or Electron's browser service. Honor unavailableReason()
	// only when a caller injected a custom/stub headless implementation.
	const reason = headless !== realHeadless ? headless.unavailableReason() : null;
	if (reason) {
		return { svg: "", ...(title ? { title } : {}), notes: `FAILED: ${reason}` };
	}

	const isAnnotation = Boolean(input.image || pdf);
	const mode: VisualMode = isAnnotation ? "svg" : (input.mode ?? "auto");
	const palette = opts.themePalette ?? LIGHT_VISUAL_PALETTE;
	const themeAwareSvg = !isAnnotation && (opts.themeAwareSvg ?? true);
	const pythonAnimationsEnabled = !isAnnotation && (opts.pythonAnimations ?? true);

	let pythonCaps: PythonVisualCapabilitiesPort | null = null;
	if (pythonAnimationsEnabled && opts.pythonVisual) {
		try {
			pythonCaps = await opts.pythonVisual.detectCapabilities();
		} catch {
			pythonCaps = null;
		}
	}
	const pythonEngines = availablePythonEngines(pythonCaps);
	const pythonAvailable = pythonEngines.length > 0;
	const hasPythonAnimationEngine = pythonEngines.includes("matplotlib_animation") || pythonEngines.includes("manim");

	const tools = createVisualTools({ pdf: Boolean(pdf), ...(pythonAvailable ? { pythonEngines } : {}) });
	const toolDeclarations = Object.values(tools);
	const engine = opts.engine ?? piEngineFor("visualMaker");
	const supportsVision = Array.isArray(engine.model.input) ? engine.model.input.includes("image") : true;
	// BYOK (owner, 2026-09-22): the level rides the injected engine — no
	// factory pin to consult (engine.level is the resolved/clamped value).
	const reasoning = engine.level;
	const sessionId = randomUUID();
	const capture = createBackgroundCapture({ role: "visualMaker", runId: sessionId, sourceId: opts.chatId });
	/** The picture being annotated; in PDF mode crop_page replaces it. */
	let learnerImage: LearnerImage | PdfFigureImage | undefined = input.image ?? pdf?.pageImage;

	const systemParts = [BASE_INSTRUCTIONS];
	if (isAnnotation) {
		systemParts.push(LEGACY_SVG_REQUIREMENTS, IMAGE_INSTRUCTIONS);
		if (pdf) systemParts.push(PDF_INSTRUCTIONS);
	} else {
		systemParts.push(themeAwareSvg ? buildThemeSvgInstructions(palette) : LEGACY_SVG_REQUIREMENTS);
		if (pythonAvailable) {
			systemParts.push(buildPythonVisualInstructions(pythonEngines, palette));
		}
	}
	if (!supportsVision) {
		systemParts.push(TEXT_ONLY_NOTE);
	}
	const systemPrompt = systemParts.join("\n\n");

	const promptLines: string[] = [
		pdf
			? "Brief for ONE annotated figure from the learner's PDF (from the teacher, verbatim — it is everything you know):"
			: learnerImage
				? "Brief for ONE annotated image (from the teacher, verbatim — it is everything you know):"
				: mode === "animation"
					? "Brief for ONE animated illustration (from the teacher, verbatim — it is everything you know):"
					: "Brief for ONE precise figure (from the teacher, verbatim — it is everything you know):",
		...(title ? [`Title/caption: ${title}`] : []),
		brief,
		"",
	];

	if (pdf && learnerImage) {
		promptLines.push(
			`Page ${pdf.page} of the learner's PDF follows: ${learnerImage.width}×${learnerImage.height} px. Find the figure the brief names, then crop_page to it — or, if it fills the page, place the whole page with <image href="${LEARNER_IMAGE_HREF}" … width="${learnerImage.width}" height="${learnerImage.height}"/>.`,
			"Author the SVG, render it, look at it, iterate until correct, then finish with your notes.",
		);
	} else if (learnerImage) {
		promptLines.push(
			`The learner's image follows: ${learnerImage.width}×${learnerImage.height} px. Place it with <image href="${LEARNER_IMAGE_HREF}" … width="${learnerImage.width}" height="${learnerImage.height}"/>.`,
			"Author the SVG, render it, look at it, iterate until correct, then finish with your notes.",
		);
	} else if (mode === "animation") {
		if (hasPythonAnimationEngine) {
			promptLines.push(
				"Requested mode: animation. Prefer `run_python_visual` (`matplotlib_animation` or `manim`) to create a smooth, theme-matched animated illustration, inspect the keyframes, iterate until correct, then finish with your notes.",
			);
		} else {
			promptLines.push(
				"Requested mode: animation (no Python animation engine is available here). Author a clean theme-aware SVG with gentle CSS `@keyframes` or SMIL `<animate>` motion if helpful (or a clear static diagram), render it, inspect it, then finish with your notes.",
			);
		}
	} else if (mode === "svg") {
		promptLines.push(
			pythonEngines.includes("matplotlib_svg")
				? "Requested mode: svg. Author a crisp vector SVG (with `write_svg`, or `run_python_visual` with `matplotlib_svg` for exact numerical plots), inspect the render, iterate until correct, then finish with your notes."
				: "Requested mode: svg. Author the SVG, render it, look at it, iterate until correct, then finish with your notes.",
		);
	} else {
		promptLines.push(
			pythonAvailable
				? "Author a crisp theme-aware SVG (or use `run_python_visual` for exact Matplotlib plots or Python animations when motion clearly serves the brief), inspect the render/keyframes, iterate until correct, then finish with your notes."
				: "Author the SVG, render it, look at it, iterate until correct, then finish with your notes.",
		);
	}
	const prompt = promptLines.join("\n");

	let messages: Message[] = [{ role: "user", content: prompt, timestamp: Date.now() }];
	if (learnerImage) {
		if (!supportsVision) {
			return { svg: "", ...(title ? { title } : {}), notes: "FAILED: annotating an image requires a vision-capable model." };
		}
		const shown = await processImage(Buffer.from(learnerImage.data, "base64"), learnerImage.mimeType, {
			resizeOptions: engine.model.inputLimits?.images?.resize,
		});
		if (!shown.ok) {
			return {
				svg: "",
				...(title ? { title } : {}),
				notes: `FAILED: showing the learner's image to the maker failed — ${shown.message}`,
			};
		}
		messages = [
			{
				role: "user",
				content: [
					{ type: "text", text: [prompt, ...shown.hints].join("\n") },
					{ type: "image", data: shown.data, mimeType: shown.mimeType },
				],
				timestamp: Date.now(),
			},
		];
	}

	/** Render-only embedding/token resolution; persisted SVGs keep placeholders and CSS tokens. */
	const render = (svg: string): Promise<Buffer> => {
		if (learnerImage) {
			return headless.renderSvg(embedLearnerImage(svg, learnerImage), { nativeOnly: true });
		}
		const prepared = prepareSvgForRaster(svg, palette);
		return headless.renderSvg(prepared.svg, { background: prepared.background });
	};

	/** Image mode: the problem with an SVG that doesn't place the picture
	 *  exactly once (null = fine, and always fine without an image). */
	const placementProblem = (svg: string): string | null => {
		if (!learnerImage) return null;
		return annotationPlacementProblem(svg, learnerImage.width, learnerImage.height);
	};

	let currentSvg: string | null = null;
	/** The svg shown in the most recent render (null = never rendered). */
	let renderedSvg: string | null = null;
	/** Verified animation media produced by run_python_visual (matplotlib_animation / manim). */
	let currentMedia: VisualMediaAsset | null = null;
	let generator: VisualGenerator = "svg";
	let sourceCode: string | undefined;
	let finalText = "";
	let captureError: unknown;
	const requests = createWorkerRequestScope(engine.streamFn, opts.abortSignal);
	const streamEngine = { ...engine, streamFn: backgroundCaptureStream(requests.streamFn, capture) };

	// A single task-owned tool executor enforces placement, exact edits,
	// crop replacement and render verification for both frontends. Each
	// frontend decides only where the resulting preview is carried.
	type Preview = Extract<ProcessImageResult, { ok: true }>;
	type Crop = { image: Preview; width: number; height: number; discardedSvg: boolean };
	type ToolOutcome = { kind: "text"; text: string } | { kind: "render"; image: Preview } | ({ kind: "crop" } & Crop);
	const textResult = (text: string): ToolOutcome => ({ kind: "text", text });
	const cropText = (crop: Crop, inline: boolean) =>
		`Cropped: ${crop.width}×${crop.height} px — ${inline ? "it" : "the crop follows in the next message. It"} is now the picture you annotate: place it with <image href="${LEARNER_IMAGE_HREF}" … width="${crop.width}" height="${crop.height}"/>.`
		+ (crop.discardedSvg ? " Your earlier SVG was discarded; write_svg again." : "");
	const previewBlocks = (text: string, image: Preview) => [
		{ type: "text" as const, text: [text, ...image.hints].join("\n") },
		{ type: "image" as const, data: image.data, mimeType: image.mimeType },
	];
	const executeTool = async (name: string, args: Record<string, unknown>): Promise<ToolOutcome> => {
		if (name === "write_svg") {
			const svg = args.svg;
			if (typeof svg !== "string" || !svg.includes("<svg")) return textResult("ERROR: expected a complete <svg>…</svg> document in the `svg` field.");
			const problem = placementProblem(svg);
			if (problem) return textResult(`ERROR: ${problem}.`);
			currentSvg = svg;
			opts.onActivity?.(`write_svg: ${(svg.length / 1024).toFixed(1)} KB`);
			return textResult(`Saved (${svg.length} bytes). Call render_svg to look at it.`);
		}
		if (name === "edit_svg") {
			if (!currentSvg) return textResult("ERROR: nothing to edit — call write_svg first.");
			if (typeof args.old_text !== "string" || typeof args.new_text !== "string" || !args.old_text) return textResult("ERROR: expected old_text (non-empty) and new_text strings.");
			const occurrences = currentSvg.split(args.old_text).length - 1;
			if (occurrences === 0) return textResult(`ERROR: old_text not found. Closest line for reference:\n${snippetAround(currentSvg, args.old_text)}`);
			if (occurrences > 1) return textResult(`ERROR: old_text appears ${occurrences} times — it must match EXACTLY ONCE. Include more surrounding context to make it unique.`);
			const edited = currentSvg.replace(args.old_text, args.new_text);
			const problem = placementProblem(edited);
			if (problem) return textResult(`ERROR: edit not applied — ${problem}.`);
			currentSvg = edited;
			opts.onActivity?.("edit_svg: applied");
			return textResult("OK — replaced 1 occurrence. Call render_svg to look at the edited SVG.");
		}
		if (name === "render_svg") {
			if (!currentSvg) return textResult("ERROR: nothing to render — call write_svg first.");
			try {
				const png = await render(currentSvg);
				const image = await processImage(png, "image/png", { resizeOptions: engine.model.inputLimits?.images?.resize });
				opts.abortSignal?.throwIfAborted();
				if (!image.ok) throw new Error(image.message);
				renderedSvg = currentSvg;
				opts.onActivity?.("render_svg: inspecting render");
				return { kind: "render", image };
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				opts.onActivity?.("render_svg: render error");
				return textResult(`RENDER ERROR (the SVG may be malformed): ${msg}. Fix it with write_svg and render again.`);
			}
		}
		if (name === "crop_page" && pdf) {
			const { x, y, width, height } = args;
			if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number") {
				return textResult("ERROR: expected numbers x, y, width and height (page-image pixels).");
			}
			try {
				const cropped = await pdf.crop({ x, y, width, height }, opts.abortSignal);
				const shown = await processImage(Buffer.from(cropped.data, "base64"), cropped.mimeType, { resizeOptions: engine.model.inputLimits?.images?.resize });
				opts.abortSignal?.throwIfAborted();
				if (!shown.ok) throw new Error(shown.message);
				const discardedSvg = currentSvg !== null;
				learnerImage = cropped;
				currentSvg = null;
				renderedSvg = null;
				opts.onActivity?.(`crop_page: ${cropped.width}×${cropped.height} px`);
				return { kind: "crop", image: shown, width: cropped.width, height: cropped.height, discardedSvg };
			} catch (err) {
				opts.abortSignal?.throwIfAborted();
				const msg = err instanceof Error ? err.message : String(err);
				return textResult(`ERROR: crop failed — ${msg}.`);
			}
		}
		const known = pdf ? "write_svg, edit_svg, render_svg, or crop_page" : "write_svg, edit_svg, or render_svg";
		return textResult(`ERROR: unknown tool "${name}". Use ${known}.`);
	};

	try {
		if (engine.model.provider === ANTIGRAVITY_PROVIDER) {
			opts.abortSignal?.throwIfAborted();
			const acpSessionKey = `visual-maker:${sessionId}`;
			const labels = { write_svg: "Write SVG", edit_svg: "Edit SVG", render_svg: "Render SVG", ...(pdf ? { crop_page: "Crop Page" } : {}) };
			const agentTools: AgentTool<any, any>[] = Object.entries(labels).map(([name, label]) => ({
				...tools[name]!, label,
				execute: async (_id, args: Record<string, unknown>) => {
					const outcome = await executeTool(name, args ?? {});
					opts.abortSignal?.throwIfAborted();
					if (outcome.kind === "text") return { content: [{ type: "text", text: outcome.text }], details: null, isError: outcome.text.startsWith("ERROR:") || outcome.text.startsWith("RENDER ERROR") };
					const text = outcome.kind === "render" ? LOOK_MESSAGE : [cropText(outcome, true), cropLookMessage(outcome.width, outcome.height)].join("\n");
					return { content: previewBlocks(text, outcome.image), details: null };
				},
			}));
			let turns = 0;
			const agent = createAppAgent({
				identity: APP_IDENTITY,
				sessionId,
				initialState: {
					systemPrompt,
					model: engine.model,
					thinkingLevel: reasoning,
					tools: agentTools,
					messages: messages as AgentMessage[],
				},
				streamFn: streamEngine.streamFn,
				...(opts.chatId ? { onProviderStreamEvent: providerEventObserver(opts.chatId, "job:visualMaker") } : {}),
				prepareRequest: (request) => {
					opts.abortSignal?.throwIfAborted();
					capture?.begin(request.model, request.context, request.thinkingLevel);
				},
				finishTurn: () => {
					turns++;
					if (maxIterations !== undefined && turns >= maxIterations) return { action: "end" };
				},
			}, {
				chatId: acpSessionKey,
				acquireRequest: acquireNativeWorkerRequest,
				onUsage: (usage) => opts.onUsage?.(usage),
				runAcp: opts.runAcp,
			});
			const onAbort = () => agent.abort();
			opts.abortSignal?.addEventListener("abort", onAbort, { once: true });
			let errorMessage: string | undefined;
			let aborted = false;
			agent.subscribe((event: AgentEvent) => {
				if (event.type !== "message_end") return;
				const role = (event.message as { role?: string }).role;
				if (role === "assistant") {
					const m = event.message as AssistantMessage;
					capture?.reply(m);
					if (m.stopReason === "aborted") aborted = true;
					else if (m.stopReason === "error") errorMessage = m.errorMessage ?? "the model call failed";
				} else if (role === "toolResult") {
					capture?.toolResult(event.message as ToolResultMessage);
				}
			});
			try {
				await agent.continue();
				if (aborted || opts.abortSignal?.aborted) {
					const err = new Error("aborted");
					err.name = "AbortError";
					throw err;
				}
				if (errorMessage !== undefined) throw new Error(errorMessage);
				const maxNudges = maxIterations === undefined ? 3 : Math.max(0, maxIterations - 1);
				for (let nudge = 0; currentSvg && renderedSvg !== currentSvg && nudge < maxNudges &&
					(maxIterations === undefined || turns < maxIterations); nudge++) {
					if (!commitLiveAcpSession(acpSessionKey, agent.state.messages)) throw new Error("Antigravity visual maker's native continuation is not synchronized");
					let png: Buffer;
					try {
						png = await render(currentSvg);
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						return { svg: "", notes: `FAILED: rendering the final SVG failed — ${msg}` };
					}
					const image = await processImage(png, "image/png", { resizeOptions: engine.model.inputLimits?.images?.resize });
					opts.abortSignal?.throwIfAborted();
					if (!image.ok) return { svg: "", notes: `FAILED: inspecting the final SVG failed — ${image.message}` };
					opts.onActivity?.("render_svg: inspecting final render");
					renderedSvg = currentSvg;
					await agent.prompt({
						role: "user",
						content: [
							{ type: "text", text: [UNLOOKED_FINISH_MESSAGE, ...image.hints].join("\n") },
							{ type: "image", data: image.data, mimeType: image.mimeType },
						],
						timestamp: Date.now(),
					});
					if (aborted || opts.abortSignal?.aborted) {
						const err = new Error("aborted");
						err.name = "AbortError";
						throw err;
					}
					if (errorMessage !== undefined) throw new Error(errorMessage);
				}
				const assistants = agent.state.messages.filter((m) => (m as { role?: string }).role === "assistant") as AssistantMessage[];
				const last = assistants[assistants.length - 1];
				finalText = last
					? last.content
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map((c) => c.text)
						.join("")
						.trim()
					: "";
				if (currentSvg && renderedSvg !== currentSvg) {
					return { svg: "", notes: `FAILED: iteration limit (${maxIterations ?? 4}) reached without a verified SVG.` };
				}
				return finish({
					svg: currentSvg,
					media: currentMedia,
					finalText,
					image: learnerImage,
					title,
					generator,
					sourceCode,
				});
			} finally {
				opts.abortSignal?.removeEventListener("abort", onAbort);
				await closeLiveAcpSession(acpSessionKey);
			}
		}

		for (let iteration = 0; maxIterations === undefined || iteration < maxIterations; iteration++) {
			// One model call per iteration (streamSimple, no agent loop — this
			// loop owns tool execution and the image-in-the-loop injection).
			const result = await streamOnce(
				streamEngine,
				systemPrompt,
				messages,
				toolDeclarations,
				sessionId,
				reasoning,
				opts.abortSignal,
				opts.chatId ? providerEventObserver(opts.chatId, "job:visualMaker") : undefined,
				capture,
			);
			// Money channel: each iteration is one model call.
			opts.onUsage?.(result.usage);
			messages = [...messages, result];

			const toolCalls = result.content.filter((c): c is Extract<typeof c, { type: "toolCall" }> => c.type === "toolCall");
			if (toolCalls.length === 0) {
				finalText = result.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join("")
					.trim();
				// Doctrine gate: never deliver an unrendered/unlooked SVG. If the current
				// SVG changed since its last render (or was never rendered), render it now;
				// when vision is supported, show it and make the model look before finishing.
				if (currentSvg && renderedSvg !== currentSvg) {
					let png: Buffer;
					try {
						png = await render(currentSvg);
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						return { svg: "", ...(title ? { title } : {}), notes: `FAILED: rendering the final SVG failed — ${msg}` };
					}
					opts.abortSignal?.throwIfAborted();
					if (supportsVision) {
						const image = await processImage(png, "image/png", { resizeOptions: engine.model.inputLimits?.images?.resize });
						opts.abortSignal?.throwIfAborted();
						if (!image.ok) {
							return {
								svg: "",
								...(title ? { title } : {}),
								notes: `FAILED: inspecting the final SVG failed — ${image.message}`,
							};
						}
						renderedSvg = currentSvg;
						opts.onActivity?.("render_svg: inspecting final render");
						messages = [
							...messages,
							{
								role: "user",
								content: [
									{ type: "text", text: [UNLOOKED_FINISH_MESSAGE, ...image.hints].join("\n") },
									{ type: "image", data: image.data, mimeType: image.mimeType },
								],
								timestamp: Date.now(),
							},
						];
						continue;
					}
					renderedSvg = currentSvg;
					opts.onActivity?.("render_svg: rendered final SVG");
				}
				return finish({
					svg: currentSvg,
					media: currentMedia,
					finalText,
					image: learnerImage,
					title,
					generator,
					sourceCode,
				});
			}

			const toolResults: ToolResultMessage[] = [];
			let renderImage: Extract<ProcessImageResult, { ok: true }> | null = null; // appended AFTER the tool results
			let pendingKeyframes: Array<{ label: string; image: Extract<ProcessImageResult, { ok: true }> }> | null = null;
			let cropImage: {
				image: Extract<ProcessImageResult, { ok: true }>;
				width: number;
				height: number;
				resultIndex: number;
				discardedSvg: boolean;
			} | null = null;

			for (const call of toolCalls) {
				if (call.name === "write_svg") {
					const svg = (call.arguments as { svg?: unknown }).svg;
					if (typeof svg !== "string" || !svg.includes("<svg")) {
						toolResults.push(toolText(call.id, call.name, "ERROR: expected a complete <svg>…</svg> document in the `svg` field."));
						continue;
					}
					const problem = placementProblem(svg);
					if (problem) {
						toolResults.push(toolText(call.id, call.name, `ERROR: ${problem}.`));
						continue;
					}
					currentSvg = svg;
					currentMedia = null;
					generator = "svg";
					sourceCode = undefined;
					pendingKeyframes = null;
					renderImage = null;
					opts.onActivity?.(`write_svg: ${(svg.length / 1024).toFixed(1)} KB`);
					toolResults.push(toolText(call.id, call.name, `Saved (${svg.length} bytes). Call render_svg to look at it.`));
				} else if (call.name === "edit_svg") {
					const edit = call.arguments as { old_text?: unknown; new_text?: unknown };
					if (!currentSvg) {
						toolResults.push(toolText(call.id, call.name, "ERROR: nothing to edit — call write_svg first."));
						continue;
					}
					if (typeof edit.old_text !== "string" || typeof edit.new_text !== "string" || !edit.old_text) {
						toolResults.push(toolText(call.id, call.name, "ERROR: expected old_text (non-empty) and new_text strings."));
						continue;
					}
					const occurrences = currentSvg.split(edit.old_text).length - 1;
					if (occurrences === 0) {
						toolResults.push(
							toolText(
								call.id,
								call.name,
								`ERROR: old_text not found. Closest line for reference:\n${snippetAround(currentSvg, edit.old_text)}`,
							),
						);
						continue;
					}
					if (occurrences > 1) {
						toolResults.push(
							toolText(
								call.id,
								call.name,
								`ERROR: old_text appears ${occurrences} times — it must match EXACTLY ONCE. Include more surrounding context to make it unique.`,
							),
						);
						continue;
					}
					const edited: string = currentSvg.replace(edit.old_text, edit.new_text);
					const problem = placementProblem(edited);
					if (problem) {
						toolResults.push(toolText(call.id, call.name, `ERROR: edit not applied — ${problem}.`));
						continue;
					}
					currentSvg = edited;
					currentMedia = null;
					pendingKeyframes = null;
					opts.onActivity?.("edit_svg: applied");
					toolResults.push(toolText(call.id, call.name, "OK — replaced 1 occurrence. Call render_svg to look at the edited SVG."));
				} else if (call.name === "render_svg") {
					if (!currentSvg) {
						toolResults.push(toolText(call.id, call.name, "ERROR: nothing to render — call write_svg first."));
						continue;
					}
					try {
						const png = await render(currentSvg);
						opts.abortSignal?.throwIfAborted();
						if (supportsVision) {
							const image = await processImage(png, "image/png", { resizeOptions: engine.model.inputLimits?.images?.resize });
							opts.abortSignal?.throwIfAborted();
							if (!image.ok) throw new Error(image.message);
							renderImage = image;
							renderedSvg = currentSvg;
							pendingKeyframes = null;
							opts.onActivity?.("render_svg: inspecting render");
							toolResults.push(toolText(call.id, call.name, "Rendered — the PNG follows in the next message. Look at it."));
						} else {
							renderedSvg = currentSvg;
							pendingKeyframes = null;
							opts.onActivity?.("render_svg: rendered");
							toolResults.push(
								toolText(
									call.id,
									call.name,
									"Rendered cleanly (PNG rasterization succeeded; visual preview omitted because this model does not accept image input). Double-check your SVG geometry and labels, then finish with your notes.",
								),
							);
						}
					} catch (err) {
						opts.abortSignal?.throwIfAborted();
						const msg = err instanceof Error ? err.message : String(err);
						opts.onActivity?.("render_svg: render error");
						toolResults.push(
							toolText(call.id, call.name, `RENDER ERROR (the SVG may be malformed): ${msg}. Fix it with write_svg and render again.`),
						);
					}
				} else if (call.name === "run_python_visual" && pythonAvailable && opts.pythonVisual) {
					const args = call.arguments as { engine?: unknown; code?: unknown };
					const pyEngine = typeof args.engine === "string" ? (args.engine as PythonVisualEnginePort) : undefined;
					const code = typeof args.code === "string" ? args.code : "";
					if (!pyEngine || !pythonEngines.includes(pyEngine)) {
						toolResults.push(
							toolText(call.id, call.name, `ERROR: expected engine to be one of ${pythonEngines.join(", ")}.`),
						);
						continue;
					}
					if (!code.trim()) {
						toolResults.push(toolText(call.id, call.name, "ERROR: expected a non-empty Python script in the `code` field."));
						continue;
					}
					opts.onActivity?.(`run_python_visual: ${pyEngine}`);
					try {
						const pyRes = await opts.pythonVisual.runScript({
							engine: pyEngine,
							code,
							palette,
							abortSignal: opts.abortSignal,
							onActivity: (line) => opts.onActivity?.(`${pyEngine}: ${line}`),
						});
						opts.abortSignal?.throwIfAborted();
						if (!pyRes.ok) {
							opts.onActivity?.(`run_python_visual: ${pyEngine} error`);
							toolResults.push(
								toolText(
									call.id,
									call.name,
									`ERROR: ${pyEngine} failed — ${pyRes.error}\nFix your Python script and call run_python_visual again, or fall back to write_svg.`,
								),
							);
							continue;
						}
						if (pyRes.engine === "matplotlib_svg") {
							currentSvg = pyRes.svg;
							renderedSvg = null;
							currentMedia = null;
							generator = "matplotlib";
							sourceCode = code;
							pendingKeyframes = null;
							if (supportsVision && pyRes.previewPngBase64) {
								const image = await processImage(Buffer.from(pyRes.previewPngBase64, "base64"), "image/png", {
									resizeOptions: engine.model.inputLimits?.images?.resize,
								});
								opts.abortSignal?.throwIfAborted();
								if (image.ok) {
									renderImage = image;
									renderedSvg = pyRes.svg;
									opts.onActivity?.("matplotlib_svg: inspecting render");
									toolResults.push(
										toolText(
											call.id,
											call.name,
											"Rendered Matplotlib SVG — the preview PNG follows in the next message. Look at it critically before finishing.",
										),
									);
								} else {
									opts.onActivity?.("matplotlib_svg: rendered");
									toolResults.push(
										toolText(
											call.id,
											call.name,
											`Rendered Matplotlib SVG (preview image omitted: ${image.message}). Call render_svg to inspect it or adjust your script.`,
										),
									);
								}
							} else {
								if (!supportsVision) renderedSvg = pyRes.svg;
								opts.onActivity?.("matplotlib_svg: rendered");
								toolResults.push(
									toolText(
										call.id,
										call.name,
										supportsVision
											? "Rendered Matplotlib SVG cleanly. Call render_svg to inspect a rasterized preview before finishing."
											: "Rendered Matplotlib SVG cleanly (visual preview omitted because this model does not accept image input). Double-check your script and finish with your notes.",
									),
								);
							}
						} else {
							currentMedia = pyRes.media;
							currentSvg = null;
							renderedSvg = null;
							renderImage = null;
							generator = pyRes.engine === "manim" ? "manim" : "matplotlib";
							sourceCode = code;
							const durationPart = pyRes.media.durationMs ? `, ${(pyRes.media.durationMs / 1000).toFixed(1)}s` : "";
							if (supportsVision && pyRes.keyframes.length > 0) {
								const processed: Array<{ label: string; image: Extract<ProcessImageResult, { ok: true }> }> = [];
								for (const kf of pyRes.keyframes) {
									if (!kf.pngBase64) continue;
									const img = await processImage(Buffer.from(kf.pngBase64, "base64"), "image/png", {
										resizeOptions: engine.model.inputLimits?.images?.resize,
									});
									opts.abortSignal?.throwIfAborted();
									if (img.ok) processed.push({ label: kf.label, image: img });
								}
								if (processed.length > 0) {
									pendingKeyframes = processed;
									opts.onActivity?.(`${pyRes.engine}: inspecting keyframes`);
									toolResults.push(
										toolText(
											call.id,
											call.name,
											`Rendered ${pyRes.engine} animation (${pyRes.media.mimeType}${durationPart}) — ${processed.length} keyframes (${processed.map((k) => k.label).join(", ")}) follow in the next message. Inspect them critically before finishing.`,
										),
									);
								} else {
									opts.onActivity?.(`${pyRes.engine}: rendered`);
									toolResults.push(
										toolText(
											call.id,
											call.name,
											`Rendered ${pyRes.engine} animation (${pyRes.media.mimeType}${durationPart}; keyframe previews could not be attached). Review your script or finish with your notes.`,
										),
									);
								}
							} else {
								opts.onActivity?.(`${pyRes.engine}: rendered`);
								toolResults.push(
									toolText(
										call.id,
										call.name,
										`Rendered ${pyRes.engine} animation (${pyRes.media.mimeType}${durationPart})${
											supportsVision
												? ""
												: " — keyframe previews omitted because this model does not accept image input"
										}. Review your script and finish with your notes.`,
									),
								);
							}
						}
					} catch (err) {
						opts.abortSignal?.throwIfAborted();
						const msg = err instanceof Error ? err.message : String(err);
						opts.onActivity?.(`run_python_visual: ${pyEngine} error`);
						toolResults.push(
							toolText(
								call.id,
								call.name,
								`ERROR: ${pyEngine} execution failed — ${msg}. Fix your Python script or fall back to write_svg.`,
							),
						);
					}
				} else if (call.name === "crop_page" && pdf) {
					const box = call.arguments as Record<string, unknown>;
					const [x, y, width, height] = [box.x, box.y, box.width, box.height];
					if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number") {
						toolResults.push(toolText(call.id, call.name, "ERROR: expected numbers x, y, width and height (page-image pixels)."));
						continue;
					}
					try {
						const cropped = await pdf.crop({ x, y, width, height }, opts.abortSignal);
						const shown = await processImage(Buffer.from(cropped.data, "base64"), cropped.mimeType, {
							resizeOptions: engine.model.inputLimits?.images?.resize,
						});
						opts.abortSignal?.throwIfAborted();
						if (!shown.ok) throw new Error(shown.message);
						const discarded = currentSvg !== null;
						learnerImage = cropped;
						currentSvg = null;
						renderedSvg = null;
						renderImage = null; // a render from earlier in this batch shows a discarded SVG
						if (cropImage) {
							const { width, height, resultIndex, discardedSvg } = cropImage;
							const prior = toolResults[resultIndex]!;
							toolResults[resultIndex] = toolText(
								prior.toolCallId,
								prior.toolName,
								`Cropped: ${width}×${height} px — superseded by a later successful crop in this reply. This preview is not shown; do not annotate it.` +
									(discardedSvg ? " This crop discarded the SVG that preceded it." : ""),
							);
						}
						cropImage = {
							image: shown,
							width: cropped.width,
							height: cropped.height,
							resultIndex: toolResults.length,
							discardedSvg: discarded,
						};
						opts.onActivity?.(`crop_page: ${cropped.width}×${cropped.height} px`);
						toolResults.push(
							toolText(
								call.id,
								call.name,
								`Cropped: ${cropped.width}×${cropped.height} px — the crop follows in the next message. It is now the picture you annotate: place it with <image href="${LEARNER_IMAGE_HREF}" … width="${cropped.width}" height="${cropped.height}"/>.` +
									(discarded ? " Your earlier SVG was discarded; write_svg again." : ""),
							),
						);
					} catch (err) {
						opts.abortSignal?.throwIfAborted();
						const msg = err instanceof Error ? err.message : String(err);
						toolResults.push(toolText(call.id, call.name, `ERROR: crop failed — ${msg}.`));
					}
				} else {
					const known = Object.keys(tools).join(", ");
					toolResults.push(toolText(call.id, call.name, `ERROR: unknown tool "${call.name}". Use ${known}.`));
				}
			}
			// Message order: assistant tool-calls → tool results → render/keyframe image(s).
			for (const result of toolResults) capture?.toolResult(result);
			messages = [...messages, ...toolResults];
			if (cropImage) {
				messages = [
					...messages,
					{
						role: "user",
						content: previewBlocks(cropLookMessage(cropImage.width, cropImage.height), cropImage.image),
						timestamp: Date.now(),
					},
				];
			}
			if (renderImage) {
				messages = [
					...messages,
					{
						role: "user",
						content: previewBlocks(LOOK_MESSAGE, renderImage),
						timestamp: Date.now(),
					},
				];
			}
			if (pendingKeyframes && pendingKeyframes.length > 0) {
				messages = [
					...messages,
					{
						role: "user",
						content: [
							{ type: "text", text: KEYFRAMES_LOOK_MESSAGE },
							...pendingKeyframes.flatMap((kf) => [
								{ type: "text" as const, text: [`Keyframe: ${kf.label}`, ...kf.image.hints].join("\n") },
								{ type: "image" as const, data: kf.image.data, mimeType: kf.image.mimeType },
							]),
						],
						timestamp: Date.now(),
					},
				];
			}
		}
	} catch (err) {
		captureError = err;
		const msg = err instanceof Error ? err.message : String(err);
		return { svg: "", ...(title ? { title } : {}), notes: `FAILED: the maker crashed — ${msg}` };
	} finally {
		requests.close();
		capture?.finish(captureError);
	}

	// Iteration limit: deliver the last verified animation or SVG.
	if (currentMedia) {
		return finish({
			svg: null,
			media: currentMedia,
			finalText: finalText || "Iteration limit reached — delivering the last verified animation.",
			image: learnerImage,
			title,
			generator,
			sourceCode,
		});
	}
	if (currentSvg && renderedSvg === currentSvg) {
		return finish({
			svg: currentSvg,
			media: null,
			finalText: finalText || "Iteration limit reached — delivering the last verified SVG.",
			image: learnerImage,
			title,
			generator,
			sourceCode,
		});
	}
	return {
		svg: "",
		...(title ? { title } : {}),
		notes: `FAILED: iteration limit (${maxIterations}) reached without a verified SVG.`,
	};
}

function toolText(toolCallId: string, toolName: string, value: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: value }],
		isError: value.startsWith("ERROR:") || value.startsWith("RENDER ERROR"),
		timestamp: Date.now(),
	};
}

/** One raw model call (no agent loop): drain the event stream to the final
 *  AssistantMessage; provider errors and aborts throw so the loop's catch
 *  path keeps its old generateText semantics. */
async function streamOnce(
	engine: PiEngine,
	systemPrompt: string,
	messages: Message[],
	tools: Tool[],
	sessionId: string,
	reasoning: ThinkingLevel | undefined,
	abortSignal?: AbortSignal,
	onProviderStreamEvent?: ProviderEventObserver,
	capture?: BackgroundCapture,
): Promise<AssistantMessage> {
	// 0.87.1: provider-facing contexts are TranscriptContexts — the prompt
	// and tool declarations fold into a leading system message.
	// normalizeContext is the library's only Context→TranscriptContext entry.
	const stream = engine.streamFn(engine.model, normalizeContext({ systemPrompt, messages, tools }), {
		sessionId,
		reasoning: reasoning && reasoning !== "off" ? reasoning : undefined,
		signal: abortSignal,
		onProviderStreamEvent: onProviderStreamEvent as never,
	} as never);
	for await (const event of stream) {
		if (event.type === "done") {
			capture?.reply(event.message);
			return event.message;
		}
		if (event.type === "error") {
			capture?.reply(event.error);
			if (event.reason === "aborted") {
				const err = new Error("aborted");
				err.name = "AbortError";
				throw err;
			}
			throw new Error(event.error.errorMessage ?? "the model call failed");
		}
	}
	throw new Error("the model stream ended without a result");
}

/** A 3-line numbered context window around the closest fuzzy match for a
 *  failed edit — enough for the model to see what went wrong and retry
 *  (the pi svg_tools snippetAround semantics). */
function snippetAround(svg: string, target: string): string {
	const words = target.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0) return "(empty old_text)";
	const lines = svg.split("\n");
	let bestAt = -1;
	let bestScore = -1;
	for (let i = 0; i < lines.length; i++) {
		const score = words.filter((w) => lines[i]!.includes(w)).length;
		if (score > bestScore) {
			bestScore = score;
			bestAt = i;
		}
	}
	if (bestAt < 0) return "(no similar line found)";
	const from = Math.max(0, bestAt - 1);
	const to = Math.min(lines.length, bestAt + 2);
	return lines
		.slice(from, to)
		.map((line, idx) => `${from + idx + 1} | ${line}`)
		.join("\n");
}

function finish(opts: {
	svg: string | null;
	media: VisualMediaAsset | null;
	finalText: string;
	image?: LearnerImage | PdfFigureImage;
	title?: string;
	generator: VisualGenerator;
	sourceCode?: string;
}): VisualResult {
	const { svg, media, finalText, image, title, generator, sourceCode } = opts;
	if (!svg && !media) {
		return {
			svg: "",
			...(title ? { title } : {}),
			notes: `FAILED: the maker never wrote an SVG.${finalText ? ` (${finalText.slice(0, 300)})` : ""}`,
		};
	}
	if (media) {
		return {
			svg: "",
			...(title ? { title } : {}),
			notes: finalText || undefined,
			generator,
			...(sourceCode ? { sourceCode } : {}),
			media,
		};
	}
	const svgText = svg!;
	const themeAware = !image && isThemeAwareVisual({ svg: svgText });
	const imageMeta = image
		? {
				path: image.path,
				snapshotId: image.snapshotId,
				...("page" in image ? { page: image.page, ...(image.crop ? { crop: image.crop } : {}) } : {}),
			}
		: undefined;
	return {
		svg: svgText,
		...(title ? { title } : {}),
		notes: finalText || undefined,
		...(themeAware ? { themeAware: true } : {}),
		generator,
		...(sourceCode ? { sourceCode } : {}),
		...(imageMeta ? { image: imageMeta } : {}),
	};
}
