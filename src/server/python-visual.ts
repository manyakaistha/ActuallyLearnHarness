import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { assertDataStoreWritable, mkdirDataDirectory, PATHS } from "../../config.ts";
import type { VisualMediaAsset } from "../core/contracts/jobs.ts";

const execFileAsync = promisify(execFile);

const CAPABILITY_TIMEOUT_MS = 5_000;
const MATPLOTLIB_DEFAULT_TIMEOUT_MS = 45_000;
const MANIM_DEFAULT_TIMEOUT_MS = 90_000;
const OUTPUT_LIMIT_BYTES = 64 * 1024;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const SAFE_MEDIA_FILE_RE = /^[a-zA-Z0-9_-]+(?:\.poster)?\.(mp4|webm|gif|png)$/;

const MIME_BY_EXT: Record<string, string> = {
	".mp4": "video/mp4",
	".webm": "video/webm",
	".gif": "image/gif",
	".png": "image/png",
};

export interface PythonVisualPalette {
	mode: "dark" | "light";
	background: string;
	surface: string;
	border: string;
	text: string;
	textMuted: string;
	accent: string;
	success: string;
	warning: string;
	error: string;
	code: string;
	fontSans?: string;
	fontMono?: string;
}

export interface PythonVisualCapabilities {
	available: boolean;
	pythonPath: string | null;
	matplotlib: boolean;
	numpy: boolean;
	pillow: boolean;
	manim: boolean;
	manimPath: string | null;
	ffmpeg: boolean;
	ffmpegPath: string | null;
}

export type PythonVisualEngine = "matplotlib_svg" | "matplotlib_animation" | "manim";

export interface PythonVisualKeyframe {
	label: string;
	pngBase64: string;
}

export interface RunPythonVisualScriptInput {
	engine: PythonVisualEngine;
	code: string;
	palette: PythonVisualPalette;
	timeoutMs?: number;
	abortSignal?: AbortSignal;
	onActivity?: (line: string) => void;
}

export type PythonVisualRunResult =
	| {
			ok: true;
			engine: "matplotlib_svg";
			svg: string;
			previewPngBase64: string;
			stdout: string;
			stderr: string;
	  }
	| {
			ok: true;
			engine: "matplotlib_animation" | "manim";
			media: VisualMediaAsset;
			keyframes: PythonVisualKeyframe[];
			stdout: string;
			stderr: string;
	  }
	| {
			ok: false;
			engine: PythonVisualEngine;
			error: string;
			stdout: string;
			stderr: string;
	  };

let cachedCapabilities: PythonVisualCapabilities | null = null;
let inflightCapabilities: Promise<PythonVisualCapabilities> | null = null;

function dedupeCandidates(candidates: Array<string | undefined>): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const raw of candidates) {
		const trimmed = raw?.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

function buildAugmentedPath(extraDirs: Array<string | null | undefined> = []): string {
	const sep = path.delimiter;
	const existing = (process.env.PATH ?? "").split(sep).filter(Boolean);
	const parts = [...existing];
	const additions = [
		...extraDirs.filter((d): d is string => Boolean(d && d.trim())),
		...(process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]),
	];
	for (const dir of additions) {
		if (!parts.includes(dir)) parts.push(dir);
	}
	return parts.join(sep);
}

function buildSanitizedEnv(extra: Record<string, string> = {}, extraPathDirs: Array<string | null | undefined> = []): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		NODE_ENV: process.env.NODE_ENV,
		PATH: buildAugmentedPath(extraPathDirs),
		LANG: process.env.LANG || "en_US.UTF-8",
		LC_ALL: process.env.LC_ALL || "en_US.UTF-8",
		...(process.env.HOME ? { HOME: process.env.HOME } : {}),
		...(process.env.USERPROFILE ? { USERPROFILE: process.env.USERPROFILE } : {}),
		...(process.env.PYTHONUSERBASE ? { PYTHONUSERBASE: process.env.PYTHONUSERBASE } : {}),
		...(process.env.VIRTUAL_ENV ? { VIRTUAL_ENV: process.env.VIRTUAL_ENV } : {}),
		...(process.env.CONDA_PREFIX ? { CONDA_PREFIX: process.env.CONDA_PREFIX } : {}),
		...extra,
	};
	if (process.platform === "win32") {
		if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
		if (process.env.WINDIR) env.WINDIR = process.env.WINDIR;
		if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
	}
	return env;
}

interface PythonProbeSpecs {
	matplotlib: boolean;
	numpy: boolean;
	PIL: boolean;
	manim: boolean;
}

async function probePythonBinary(pythonBin: string, env: NodeJS.ProcessEnv): Promise<PythonProbeSpecs | null> {
	try {
		const { stdout } = await execFileAsync(
			/* turbopackIgnore: true */ pythonBin,
			[
				"-c",
				"import importlib.util, json; print(json.dumps({m: bool(importlib.util.find_spec(m)) for m in ('matplotlib', 'numpy', 'PIL', 'manim')}))",
			],
			{ timeout: CAPABILITY_TIMEOUT_MS, windowsHide: true, env, maxBuffer: 64 * 1024 },
		);
		const parsed = JSON.parse(stdout.trim()) as Partial<PythonProbeSpecs>;
		return {
			matplotlib: Boolean(parsed.matplotlib),
			numpy: Boolean(parsed.numpy),
			PIL: Boolean(parsed.PIL),
			manim: Boolean(parsed.manim),
		};
	} catch {
		return null;
	}
}

async function probeBinary(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
	try {
		await execFileAsync(/* turbopackIgnore: true */ bin, args, {
			timeout: CAPABILITY_TIMEOUT_MS,
			windowsHide: true,
			env,
			maxBuffer: 64 * 1024,
		});
		return true;
	} catch {
		return false;
	}
}

async function probeCapabilitiesUncached(): Promise<PythonVisualCapabilities> {
	const env = buildSanitizedEnv();
	const pythonCandidates = dedupeCandidates([
		process.env.LH_PYTHON_PATH,
		"/opt/homebrew/bin/python3",
		"/usr/local/bin/python3",
		"/usr/bin/python3",
		"python3",
	]);
	const ffmpegCandidates = dedupeCandidates([
		process.env.LH_FFMPEG_PATH,
		"/opt/homebrew/bin/ffmpeg",
		"/usr/local/bin/ffmpeg",
		"/usr/bin/ffmpeg",
		"ffmpeg",
	]);
	const manimCandidates = dedupeCandidates([
		process.env.LH_MANIM_PATH,
		"/opt/homebrew/bin/manim",
		"/usr/local/bin/manim",
		"manim",
	]);

	let pythonPath: string | null = null;
	let specs: PythonProbeSpecs = { matplotlib: false, numpy: false, PIL: false, manim: false };
	const explicitPython = process.env.LH_PYTHON_PATH?.trim();

	for (const candidate of pythonCandidates) {
		const probed = await probePythonBinary(candidate, env);
		if (!probed) continue;
		if (!pythonPath) {
			pythonPath = candidate;
			specs = probed;
		}
		if (candidate === explicitPython || probed.matplotlib || probed.manim) {
			pythonPath = candidate;
			specs = probed;
			break;
		}
	}

	const [ffmpegPath, manimPath] = await Promise.all([
		(async (): Promise<string | null> => {
			for (const candidate of ffmpegCandidates) {
				if (await probeBinary(candidate, ["-version"], env)) return candidate;
			}
			return null;
		})(),
		(async (): Promise<string | null> => {
			for (const candidate of manimCandidates) {
				if (await probeBinary(candidate, ["--version"], env)) return candidate;
			}
			return null;
		})(),
	]);

	const manim = specs.manim || manimPath !== null;
	const available = pythonPath !== null && (specs.matplotlib || manim);

	return {
		available,
		pythonPath,
		matplotlib: specs.matplotlib,
		numpy: specs.numpy,
		pillow: specs.PIL,
		manim,
		manimPath,
		ffmpeg: ffmpegPath !== null,
		ffmpegPath,
	};
}

export async function detectPythonVisualCapabilities(opts?: { refresh?: boolean }): Promise<PythonVisualCapabilities> {
	if (!opts?.refresh && cachedCapabilities) return cachedCapabilities;
	if (!opts?.refresh && inflightCapabilities) return inflightCapabilities;
	const promise = probeCapabilitiesUncached()
		.then((caps) => {
			cachedCapabilities = caps;
			return caps;
		})
		.finally(() => {
			if (inflightCapabilities === promise) inflightCapabilities = null;
		});
	inflightCapabilities = promise;
	return promise;
}

function createBoundedOutputCapture(onLine?: (line: string) => void) {
	const bytes = Buffer.alloc(OUTPUT_LIMIT_BYTES);
	let length = 0;
	let truncated = false;
	let lineBuffer = "";

	const flushLines = (final: boolean) => {
		if (!onLine) return;
		const parts = lineBuffer.split(/\r?\n/);
		lineBuffer = final ? "" : (parts.pop() ?? "");
		for (const part of parts) {
			const trimmed = part.trim();
			if (trimmed) onLine(trimmed.slice(0, 240));
		}
	};

	return {
		append(chunk: Buffer) {
			const remaining = OUTPUT_LIMIT_BYTES - length;
			const count = Math.min(remaining, chunk.length);
			if (count > 0) {
				chunk.copy(bytes, length, 0, count);
				length += count;
			}
			if (chunk.length > remaining) truncated = true;
			if (onLine) {
				lineBuffer += chunk.toString("utf8");
				if (lineBuffer.length > 4096) lineBuffer = lineBuffer.slice(-4096);
				flushLines(false);
			}
		},
		flush() {
			flushLines(true);
		},
		text(): string {
			let end = length;
			if (truncated && end > 0) {
				let start = end - 1;
				while (start > 0 && (bytes[start]! & 0xc0) === 0x80) start--;
				const lead = bytes[start]!;
				const width =
					lead >= 0xf0 && lead <= 0xf4 ? 4 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xc2 && lead <= 0xdf ? 2 : 1;
				if (end - start < width) end = start;
			}
			const base = bytes.subarray(0, end).toString("utf8");
			return truncated ? `${base}\n...[truncated at 64 KiB]` : base;
		},
	};
}

interface SubprocessOutcome {
	exitCode: number | null;
	exitSignal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	launchError?: string;
	stdout: string;
	stderr: string;
}

async function runIsolatedProcess(opts: {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	abortSignal?: AbortSignal;
	onActivity?: (line: string) => void;
}): Promise<SubprocessOutcome> {
	const stdout = createBoundedOutputCapture(opts.onActivity);
	const stderr = createBoundedOutputCapture(opts.onActivity);

	if (opts.abortSignal?.aborted) {
		return {
			exitCode: null,
			exitSignal: null,
			timedOut: false,
			aborted: true,
			stdout: "",
			stderr: "",
		};
	}

	let child;
	try {
		child = spawn(/* turbopackIgnore: true */ opts.command, opts.args, {
			cwd: opts.cwd,
			env: opts.env,
			shell: false,
			detached: process.platform !== "win32",
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		return {
			exitCode: null,
			exitSignal: null,
			timedOut: false,
			aborted: false,
			launchError: error instanceof Error ? error.message : String(error),
			stdout: "",
			stderr: "",
		};
	}

	return new Promise<SubprocessOutcome>((resolve) => {
		let timedOut = false;
		let aborted = false;
		let launchError: string | undefined;
		let rootExited = false;
		let pipesClosed = false;
		let finishing = false;
		let exitCode: number | null = null;
		let exitSignal: NodeJS.Signals | null = null;
		let termination: Promise<void> | undefined;

		const terminate = (): Promise<void> => {
			if (termination) return termination;
			if (child.pid === undefined) return Promise.resolve();
			if (process.platform !== "win32") {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					// Process group may already have exited.
				}
				if (!rootExited) {
					try {
						child.kill("SIGKILL");
					} catch {
						// Ignore already-exited child.
					}
				}
				termination = Promise.resolve();
			} else {
				termination = new Promise<void>((done) => {
					const killer = spawn(/* turbopackIgnore: true */ "taskkill", ["/PID", String(child.pid), "/T", "/F"], {
						stdio: "ignore",
						windowsHide: true,
						shell: false,
					});
					killer.on("error", () => {
						try {
							child.kill("SIGKILL");
						} catch {
							// Ignore.
						}
						done();
					});
					killer.on("close", () => {
						try {
							child.kill("SIGKILL");
						} catch {
							// Ignore.
						}
						done();
					});
				});
			}
			return termination;
		};

		const finalize = () => {
			if (finishing || !rootExited || (!pipesClosed && !timedOut && !aborted)) return;
			finishing = true;
			clearTimeout(timer);
			opts.abortSignal?.removeEventListener("abort", onAbort);
			stdout.flush();
			stderr.flush();
			void terminate().then(() => {
				resolve({
					exitCode,
					exitSignal,
					timedOut,
					aborted,
					...(launchError ? { launchError } : {}),
					stdout: stdout.text(),
					stderr: stderr.text(),
				});
			});
		};

		const stop = () => {
			void terminate();
			child.stdout.destroy();
			child.stderr.destroy();
			finalize();
		};

		const onAbort = () => {
			aborted = true;
			stop();
		};

		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, opts.timeoutMs);

		opts.abortSignal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => stdout.append(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderr.append(chunk));

		child.on("error", (error) => {
			launchError = error.message;
			if (child.pid === undefined) rootExited = true;
			void terminate();
			finalize();
		});

		child.on("exit", (code, sig) => {
			rootExited = true;
			exitCode = code;
			exitSignal = sig;
			void terminate();
			finalize();
		});

		child.on("close", (code, sig) => {
			if (!rootExited) {
				rootExited = true;
				exitCode = code;
				exitSignal = sig;
			}
			pipesClosed = true;
			finalize();
		});

		if (opts.abortSignal?.aborted) onAbort();
	});
}

function buildLhThemePython(opts: {
	tmpDir: string;
	palette: PythonVisualPalette;
	ffmpegPath: string | null;
}): string {
	const themeJson = JSON.stringify({
		mode: opts.palette.mode,
		background: opts.palette.background,
		surface: opts.palette.surface,
		border: opts.palette.border,
		text: opts.palette.text,
		textMuted: opts.palette.textMuted,
		accent: opts.palette.accent,
		success: opts.palette.success,
		warning: opts.palette.warning,
		error: opts.palette.error,
		code: opts.palette.code,
		...(opts.palette.fontSans ? { fontSans: opts.palette.fontSans } : {}),
		...(opts.palette.fontMono ? { fontMono: opts.palette.fontMono } : {}),
	});

	const outputSvg = JSON.stringify(path.join(/* turbopackIgnore: true */ opts.tmpDir, "output.svg"));
	const outputPng = JSON.stringify(path.join(/* turbopackIgnore: true */ opts.tmpDir, "output.png"));
	const outputVideo = JSON.stringify(path.join(/* turbopackIgnore: true */ opts.tmpDir, "output.mp4"));
	const outputGif = JSON.stringify(path.join(/* turbopackIgnore: true */ opts.tmpDir, "output.gif"));
	const ffmpegLit = JSON.stringify(opts.ffmpegPath ?? "");

	return `import json
import os

LH_THEME = json.loads(${JSON.stringify(themeJson)})

LH_BG = LH_THEME["background"]
LH_SURFACE = LH_THEME["surface"]
LH_BORDER = LH_THEME["border"]
LH_FG = LH_THEME["text"]
LH_MUTED = LH_THEME["textMuted"]
LH_ACCENT = LH_THEME["accent"]
LH_SUCCESS = LH_THEME["success"]
LH_WARNING = LH_THEME["warning"]
LH_ERROR = LH_THEME["error"]
LH_CODE = LH_THEME["code"]

LH_OUTPUT_SVG = ${outputSvg}
LH_OUTPUT_PNG = ${outputPng}
LH_OUTPUT_VIDEO = ${outputVideo}
LH_OUTPUT_GIF = ${outputGif}
LH_FFMPEG = ${ffmpegLit}


def _sans_font_list():
    raw = LH_THEME.get("fontSans") or ""
    custom = [part.strip().strip("'\\\"") for part in raw.split(",") if part.strip()]
    defaults = ["DejaVu Sans", "Arial", "Helvetica", "sans-serif"]
    seen = set()
    ordered = []
    for name in custom + defaults:
        if name and name not in seen:
            seen.add(name)
            ordered.append(name)
    return ordered


def _iter_axes(ax):
    if ax is None:
        return []
    if hasattr(ax, "flat"):
        return list(ax.flat)
    if isinstance(ax, (list, tuple)):
        items = []
        for item in ax:
            items.extend(_iter_axes(item))
        return items
    return [ax]


def apply_theme(plt_mod, fig=None, ax=None, transparent=True):
    import matplotlib as mpl

    bg_face = "none" if transparent else LH_SURFACE
    palette_cycle = []
    for c in [LH_ACCENT, LH_SUCCESS, LH_WARNING, LH_ERROR, "#8b5cf6", "#06b6d4", "#ec4899"]:
        if c and c not in palette_cycle:
            palette_cycle.append(c)

    rc = plt_mod.rcParams
    rc["figure.facecolor"] = bg_face
    rc["axes.facecolor"] = bg_face
    rc["savefig.facecolor"] = bg_face
    rc["axes.edgecolor"] = LH_BORDER
    rc["axes.labelcolor"] = LH_FG
    rc["axes.titlecolor"] = LH_FG
    rc["text.color"] = LH_FG
    rc["xtick.color"] = LH_MUTED
    rc["ytick.color"] = LH_MUTED
    rc["grid.color"] = LH_BORDER
    rc["grid.alpha"] = 0.25
    rc["grid.linewidth"] = 0.8
    rc["axes.grid"] = True
    rc["axes.spines.top"] = False
    rc["axes.spines.right"] = False
    rc["legend.facecolor"] = LH_SURFACE
    rc["legend.edgecolor"] = LH_BORDER
    rc["legend.framealpha"] = 0.9
    rc["savefig.dpi"] = 150
    rc["font.family"] = "sans-serif"
    rc["font.sans-serif"] = _sans_font_list()
    rc["axes.prop_cycle"] = mpl.cycler(color=palette_cycle)
    if LH_FFMPEG:
        rc["animation.ffmpeg_path"] = LH_FFMPEG

    if fig is not None:
        try:
            fig.patch.set_facecolor(bg_face)
            if transparent:
                fig.patch.set_alpha(0.0)
            else:
                fig.patch.set_alpha(1.0)
        except Exception:
            pass

    for axis in _iter_axes(ax):
        try:
            axis.set_facecolor(bg_face)
            for spine_name in ("top", "right"):
                if spine_name in axis.spines:
                    axis.spines[spine_name].set_visible(False)
            for spine_name in ("bottom", "left"):
                if spine_name in axis.spines:
                    axis.spines[spine_name].set_color(LH_BORDER)
            axis.tick_params(colors=LH_MUTED)
            axis.xaxis.label.set_color(LH_FG)
            axis.yaxis.label.set_color(LH_FG)
            axis.title.set_color(LH_FG)
            axis.grid(True, color=LH_BORDER, alpha=0.25, linewidth=0.8)
        except Exception:
            pass


def save_animation(anim, fps=24, dpi=150, **kwargs):
    import matplotlib.pyplot as plt

    savefig_kwargs = {"facecolor": LH_SURFACE}
    user_savefig = kwargs.pop("savefig_kwargs", None)
    if isinstance(user_savefig, dict):
        savefig_kwargs.update(user_savefig)

    if LH_FFMPEG:
        plt.rcParams["animation.ffmpeg_path"] = LH_FFMPEG
        try:
            extra_args = list(kwargs.pop("extra_args", []))
            if not extra_args:
                extra_args = [
                    "-vcodec", "libx264",
                    "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart",
                    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                ]
            anim.save(
                LH_OUTPUT_VIDEO,
                writer="ffmpeg",
                fps=fps,
                dpi=dpi,
                extra_args=extra_args,
                savefig_kwargs=savefig_kwargs,
                **kwargs,
            )
            if os.path.exists(LH_OUTPUT_VIDEO) and os.path.getsize(LH_OUTPUT_VIDEO) > 0:
                return LH_OUTPUT_VIDEO
        except Exception:
            pass

    anim.save(
        LH_OUTPUT_GIF,
        writer="pillow",
        fps=fps,
        dpi=dpi,
        savefig_kwargs=savefig_kwargs,
        **kwargs,
    )
    return LH_OUTPUT_GIF
`;
}

function buildRunnerPython(mode: "matplotlib_svg" | "matplotlib_animation"): string {
	const transparentDefault = mode === "matplotlib_svg" ? "True" : "False";
	const postHook =
		mode === "matplotlib_svg"
			? `
if (not os.path.exists(lh_theme.LH_OUTPUT_SVG) or os.path.getsize(lh_theme.LH_OUTPUT_SVG) == 0) and plt.get_fignums():
    fig = plt.gcf()
    fig.savefig(lh_theme.LH_OUTPUT_SVG, format="svg", bbox_inches="tight", transparent=True)

if (not os.path.exists(lh_theme.LH_OUTPUT_PNG) or os.path.getsize(lh_theme.LH_OUTPUT_PNG) == 0) and plt.get_fignums():
    fig = plt.gcf()
    fig.savefig(lh_theme.LH_OUTPUT_PNG, format="png", dpi=150, bbox_inches="tight", facecolor=lh_theme.LH_SURFACE)
`
			: `
has_video = any(
    os.path.exists(p) and os.path.getsize(p) > 0
    for p in (lh_theme.LH_OUTPUT_VIDEO, lh_theme.LH_OUTPUT_GIF)
)
if not has_video:
    try:
        from matplotlib.animation import Animation
        for candidate_name in ("anim", "ani", "animation"):
            obj = namespace.get(candidate_name)
            if isinstance(obj, Animation):
                lh_theme.save_animation(obj)
                break
    except Exception:
        pass
`;

	return `import os
import sys
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import lh_theme

lh_theme.apply_theme(plt, transparent=${transparentDefault})

script_path = os.path.abspath("script.py")
namespace = {
    "__name__": "__main__",
    "__file__": script_path,
}

with open(script_path, "r", encoding="utf-8") as fh:
    source = fh.read()

code = compile(source, script_path, "exec")
exec(code, namespace)
${postHook}
`;
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
	try {
		const stat = await fs.stat(/* turbopackIgnore: true */ filePath);
		return stat.isFile() && stat.size > 0;
	} catch {
		return false;
	}
}

async function findFirstMatchingFile(dir: string, extensions: string[]): Promise<string | null> {
	const entries = await fs.readdir(/* turbopackIgnore: true */ dir, { withFileTypes: true }).catch(() => []);
	for (const ext of extensions) {
		const preferred = path.join(/* turbopackIgnore: true */ dir, `output${ext}`);
		if (await fileExistsNonEmpty(preferred)) return preferred;
	}
	for (const ext of extensions) {
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			if (entry.name.toLowerCase().endsWith(ext)) {
				const full = path.join(/* turbopackIgnore: true */ dir, entry.name);
				if (await fileExistsNonEmpty(full)) return full;
			}
		}
	}
	return null;
}

async function findManimVideoFile(mediaDir: string): Promise<string | null> {
	const videosRoot = path.join(/* turbopackIgnore: true */ mediaDir, "videos");
	const found: string[] = [];

	async function walk(dir: string): Promise<void> {
		const entries = await fs.readdir(/* turbopackIgnore: true */ dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const full = path.join(/* turbopackIgnore: true */ dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "partial_movie_files") continue;
				await walk(full);
			} else if (entry.isFile() && /\.(mp4|webm|gif)$/i.test(entry.name)) {
				if (await fileExistsNonEmpty(full)) found.push(full);
			}
		}
	}

	await walk(videosRoot);
	if (found.length === 0) return null;
	// Prefer .mp4 over .webm/.gif
	found.sort((a, b) => {
		const rank = (p: string) => (p.endsWith(".mp4") ? 0 : p.endsWith(".webm") ? 1 : 2);
		return rank(a) - rank(b);
	});
	return found[0] ?? null;
}

interface MediaProbeInfo {
	width?: number;
	height?: number;
	durationMs?: number;
}

async function probeVideoWithFfmpeg(ffmpegPath: string, mediaPath: string, env: NodeJS.ProcessEnv): Promise<MediaProbeInfo> {
	const ffprobeCandidate = path.join(/* turbopackIgnore: true */ path.dirname(ffmpegPath), process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
	try {
		const { stdout } = await execFileAsync(
			/* turbopackIgnore: true */ ffprobeCandidate,
			[
				"-v",
				"error",
				"-select_streams",
				"v:0",
				"-show_entries",
				"stream=width,height:format=duration",
				"-of",
				"json",
				mediaPath,
			],
			{ timeout: 10_000, windowsHide: true, env, maxBuffer: 64 * 1024 },
		);
		const parsed = JSON.parse(stdout) as {
			streams?: Array<{ width?: number; height?: number }>;
			format?: { duration?: string };
		};
		const stream = parsed.streams?.[0];
		const durSec = parsed.format?.duration ? Number(parsed.format.duration) : NaN;
		return {
			...(typeof stream?.width === "number" && stream.width > 0 ? { width: stream.width } : {}),
			...(typeof stream?.height === "number" && stream.height > 0 ? { height: stream.height } : {}),
			...(Number.isFinite(durSec) && durSec > 0 ? { durationMs: Math.round(durSec * 1000) } : {}),
		};
	} catch {
		// Fall back to parsing `ffmpeg -i <file>` stderr output.
	}

	try {
		await execFileAsync(/* turbopackIgnore: true */ ffmpegPath, ["-i", mediaPath], {
			timeout: 10_000,
			windowsHide: true,
			env,
			maxBuffer: 64 * 1024,
		});
		return {};
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr ?? "";
		const durMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
		let durationMs: number | undefined;
		if (durMatch) {
			const hours = Number(durMatch[1]);
			const minutes = Number(durMatch[2]);
			const seconds = Number(durMatch[3]);
			const totalSec = hours * 3600 + minutes * 60 + seconds;
			if (Number.isFinite(totalSec) && totalSec > 0) durationMs = Math.round(totalSec * 1000);
		}
		const dimMatch = /Stream\s+#\d+:\d+.*Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec(stderr);
		const width = dimMatch ? Number(dimMatch[1]) : undefined;
		const height = dimMatch ? Number(dimMatch[2]) : undefined;
		return {
			...(width && width > 0 ? { width } : {}),
			...(height && height > 0 ? { height } : {}),
			...(durationMs ? { durationMs } : {}),
		};
	}
}

async function extractSingleFrameFfmpeg(opts: {
	ffmpegPath: string;
	mediaPath: string;
	outPath: string;
	seekSec: number;
	env: NodeJS.ProcessEnv;
	abortSignal?: AbortSignal;
}): Promise<Buffer | null> {
	const tryExtract = async (seekArgs: string[]): Promise<Buffer | null> => {
		const res = await runIsolatedProcess({
			command: opts.ffmpegPath,
			args: ["-y", "-loglevel", "error", ...seekArgs, "-i", opts.mediaPath, "-frames:v", "1", opts.outPath],
			cwd: path.dirname(opts.outPath),
			env: opts.env,
			timeoutMs: 15_000,
			abortSignal: opts.abortSignal,
		});
		if (res.aborted || res.timedOut) return null;
		if (res.exitCode === 0 && (await fileExistsNonEmpty(opts.outPath))) {
			return fs.readFile(/* turbopackIgnore: true */ opts.outPath);
		}
		return null;
	};

	const primary = await tryExtract(["-ss", opts.seekSec.toFixed(3)]);
	if (primary) return primary;
	return tryExtract(["-ss", "0"]);
}

async function extractVideoPosterAndKeyframes(opts: {
	ffmpegPath: string;
	mediaPath: string;
	tmpDir: string;
	env: NodeJS.ProcessEnv;
	abortSignal?: AbortSignal;
}): Promise<{
	info: MediaProbeInfo;
	posterPng: Buffer | null;
	keyframes: PythonVisualKeyframe[];
}> {
	const info = await probeVideoWithFfmpeg(opts.ffmpegPath, opts.mediaPath, opts.env);
	const durationSec = (info.durationMs ?? 0) / 1000;
	const clampSeek = (fraction: number) => {
		if (!Number.isFinite(durationSec) || durationSec <= 0.05) return 0;
		return Math.max(0, Math.min(durationSec - 0.05, durationSec * fraction));
	};

	const targets = [
		{ label: "start (5%)", fraction: 0.05, filename: "kf_start.png" },
		{ label: "middle (50%)", fraction: 0.5, filename: "kf_middle.png" },
		{ label: "end (92%)", fraction: 0.92, filename: "kf_end.png" },
	];

	const keyframes: PythonVisualKeyframe[] = [];
	let middleBuf: Buffer | null = null;
	for (const target of targets) {
		const outPath = path.join(/* turbopackIgnore: true */ opts.tmpDir, target.filename);
		const buf = await extractSingleFrameFfmpeg({
			ffmpegPath: opts.ffmpegPath,
			mediaPath: opts.mediaPath,
			outPath,
			seekSec: clampSeek(target.fraction),
			env: opts.env,
			abortSignal: opts.abortSignal,
		});
		if (buf && buf.length > 0) {
			keyframes.push({ label: target.label, pngBase64: buf.toString("base64") });
			if (target.fraction === 0.5) middleBuf = buf;
		}
	}

	const posterPng =
		middleBuf ??
		(keyframes[0] ? Buffer.from(keyframes[0].pngBase64, "base64") : null);

	return { info, posterPng, keyframes };
}

async function extractGifPosterAndKeyframes(opts: {
	pythonPath: string;
	mediaPath: string;
	tmpDir: string;
	env: NodeJS.ProcessEnv;
	abortSignal?: AbortSignal;
}): Promise<{
	info: MediaProbeInfo;
	posterPng: Buffer | null;
	keyframes: PythonVisualKeyframe[];
}> {
	const helperPath = path.join(/* turbopackIgnore: true */ opts.tmpDir, "lh_gif_extract.py");
	const helperCode = `import json
import os
import sys
from PIL import Image, ImageSequence

media_path = sys.argv[1]
out_dir = sys.argv[2]

with Image.open(media_path) as im:
    width, height = im.size
    frames = []
    duration_ms = 0
    for frame in ImageSequence.Iterator(im):
        duration_ms += int(frame.info.get("duration", im.info.get("duration", 40)) or 40)
        frames.append(frame.convert("RGBA"))

n = len(frames)
meta = {"width": width, "height": height, "durationMs": duration_ms, "files": []}
if n > 0:
    picks = [
        ("start (5%)", min(n - 1, max(0, int((n - 1) * 0.05))), "kf_start.png"),
        ("middle (50%)", min(n - 1, max(0, int((n - 1) * 0.50))), "kf_middle.png"),
        ("end (92%)", min(n - 1, max(0, int((n - 1) * 0.92))), "kf_end.png"),
    ]
    for label, idx, fname in picks:
        out_path = os.path.join(out_dir, fname)
        frames[idx].save(out_path, format="PNG")
        meta["files"].append({"label": label, "path": out_path})

print(json.dumps(meta))
`;
	await fs.writeFile(helperPath, helperCode, "utf8");
	const res = await runIsolatedProcess({
		command: opts.pythonPath,
		args: [helperPath, opts.mediaPath, opts.tmpDir],
		cwd: opts.tmpDir,
		env: opts.env,
		timeoutMs: 15_000,
		abortSignal: opts.abortSignal,
	});
	if (res.exitCode !== 0 || res.aborted || res.timedOut) {
		return { info: {}, posterPng: null, keyframes: [] };
	}

	try {
		const parsed = JSON.parse(res.stdout.trim()) as {
			width?: number;
			height?: number;
			durationMs?: number;
			files?: Array<{ label: string; path: string }>;
		};
		const keyframes: PythonVisualKeyframe[] = [];
		let middleBuf: Buffer | null = null;
		for (const item of parsed.files ?? []) {
			if (await fileExistsNonEmpty(item.path)) {
				const buf = await fs.readFile(/* turbopackIgnore: true */ item.path);
				keyframes.push({ label: item.label, pngBase64: buf.toString("base64") });
				if (item.label.startsWith("middle")) middleBuf = buf;
			}
		}
		return {
			info: {
				...(typeof parsed.width === "number" && parsed.width > 0 ? { width: parsed.width } : {}),
				...(typeof parsed.height === "number" && parsed.height > 0 ? { height: parsed.height } : {}),
				...(typeof parsed.durationMs === "number" && parsed.durationMs > 0 ? { durationMs: parsed.durationMs } : {}),
			},
			posterPng: middleBuf ?? (keyframes[0] ? Buffer.from(keyframes[0].pngBase64, "base64") : null),
			keyframes,
		};
	} catch {
		return { info: {}, posterPng: null, keyframes: [] };
	}
}

async function rasterizeSvgFallback(svg: string, surfaceBg: string): Promise<string> {
	const { Resvg } = await import("@resvg/resvg-js");
	const resvg = new Resvg(svg, {
		fitTo: { mode: "width", value: 1200 },
		font: { loadSystemFonts: true },
		background: surfaceBg,
	});
	const png = resvg.render().asPng();
	return Buffer.from(png).toString("base64");
}

function formatSubprocessFailure(outcome: SubprocessOutcome, timeoutMs: number, label: string): string {
	if (outcome.aborted) return `${label} was aborted.`;
	if (outcome.timedOut) return `${label} exceeded the ${Math.round(timeoutMs / 1000)}s timeout.`;
	if (outcome.launchError) return `Could not launch ${label}: ${outcome.launchError}`;
	if (outcome.exitSignal) return `${label} terminated by signal ${outcome.exitSignal}.`;
	const tail = (outcome.stderr || outcome.stdout).trim();
	const lines = tail ? tail.split(/\r?\n/).slice(-12).join("\n") : "";
	return lines
		? `${label} failed with exit code ${outcome.exitCode ?? "unknown"}:\n${lines}`
		: `${label} failed with exit code ${outcome.exitCode ?? "unknown"}.`;
}

async function persistVisualMedia(opts: {
	sourceMediaPath: string;
	posterPng: Buffer | null;
	ext: ".mp4" | ".webm" | ".gif";
}): Promise<{ file: string; posterFile?: string }> {
	assertDataStoreWritable(PATHS.visualMedia);
	mkdirDataDirectory(PATHS.visualMedia);

	const id = crypto.randomUUID();
	const mediaFile = `${id}${opts.ext}`;
	const mediaDest = path.join(/* turbopackIgnore: true */ PATHS.visualMedia, mediaFile);
	assertDataStoreWritable(mediaDest);
	await fs.copyFile(/* turbopackIgnore: true */ opts.sourceMediaPath, /* turbopackIgnore: true */ mediaDest);

	let posterFile: string | undefined;
	if (opts.posterPng && opts.posterPng.length > 0) {
		const candidatePoster = `${id}.poster.png`;
		const posterDest = path.join(/* turbopackIgnore: true */ PATHS.visualMedia, candidatePoster);
		assertDataStoreWritable(posterDest);
		await fs.writeFile(/* turbopackIgnore: true */ posterDest, opts.posterPng);
		posterFile = candidatePoster;
	}

	return { file: mediaFile, ...(posterFile ? { posterFile } : {}) };
}

export async function runPythonVisualScript(input: RunPythonVisualScriptInput): Promise<PythonVisualRunResult> {
	const { engine, code, palette, abortSignal, onActivity } = input;

	if (abortSignal?.aborted) {
		return { ok: false, engine, error: "Aborted.", stdout: "", stderr: "" };
	}
	if (!code || !code.trim()) {
		return { ok: false, engine, error: "Python script is empty.", stdout: "", stderr: "" };
	}

	let caps: PythonVisualCapabilities;
	try {
		caps = await detectPythonVisualCapabilities();
	} catch (error) {
		return {
			ok: false,
			engine,
			error: error instanceof Error ? error.message : String(error),
			stdout: "",
			stderr: "",
		};
	}

	if (!caps.pythonPath) {
		return {
			ok: false,
			engine,
			error: "Python 3 is not installed or could not be found.",
			stdout: "",
			stderr: "",
		};
	}

	if ((engine === "matplotlib_svg" || engine === "matplotlib_animation") && !caps.matplotlib) {
		return {
			ok: false,
			engine,
			error: "Matplotlib is not installed in the detected Python environment.",
			stdout: "",
			stderr: "",
		};
	}

	if (engine === "manim" && !caps.manim) {
		return {
			ok: false,
			engine,
			error: "Manim is not installed in the detected Python environment. Use matplotlib_animation instead.",
			stdout: "",
			stderr: "",
		};
	}

	const defaultTimeoutMs = engine === "manim" ? MANIM_DEFAULT_TIMEOUT_MS : MATPLOTLIB_DEFAULT_TIMEOUT_MS;
	const timeoutMs = input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : defaultTimeoutMs;

	let tmpDir: string | undefined;
	try {
		tmpDir = await fs.mkdtemp(path.join(/* turbopackIgnore: true */ os.tmpdir(), "lh-py-visual-"));
		const mplConfigDir = path.join(/* turbopackIgnore: true */ tmpDir, "mplconfig");
		await fs.mkdir(/* turbopackIgnore: true */ mplConfigDir, { recursive: true });

		const themeCode = buildLhThemePython({
			tmpDir,
			palette,
			ffmpegPath: caps.ffmpegPath,
		});
		await fs.writeFile(path.join(/* turbopackIgnore: true */ tmpDir, "lh_theme.py"), themeCode, "utf8");

		const extraPathDirs = [
			caps.pythonPath ? path.dirname(caps.pythonPath) : null,
			caps.ffmpegPath ? path.dirname(caps.ffmpegPath) : null,
			caps.manimPath ? path.dirname(caps.manimPath) : null,
		];
		const env = buildSanitizedEnv(
			{
				TMPDIR: tmpDir,
				MPLBACKEND: "Agg",
				MPLCONFIGDIR: mplConfigDir,
				PYTHONPATH: tmpDir,
				PYTHONUNBUFFERED: "1",
				PYTHONIOENCODING: "utf-8",
			},
			extraPathDirs,
		);

		if (engine === "matplotlib_svg") {
			await fs.writeFile(path.join(/* turbopackIgnore: true */ tmpDir, "script.py"), code, "utf8");
			await fs.writeFile(path.join(/* turbopackIgnore: true */ tmpDir, "lh_runner.py"), buildRunnerPython("matplotlib_svg"), "utf8");

			const outcome = await runIsolatedProcess({
				command: caps.pythonPath,
				args: [path.join(/* turbopackIgnore: true */ tmpDir, "lh_runner.py")],
				cwd: tmpDir,
				env,
				timeoutMs,
				abortSignal,
				onActivity,
			});

			if (outcome.aborted || outcome.timedOut || outcome.launchError || outcome.exitSignal || outcome.exitCode !== 0) {
				return {
					ok: false,
					engine,
					error: formatSubprocessFailure(outcome, timeoutMs, "Matplotlib script"),
					stdout: outcome.stdout,
					stderr: outcome.stderr,
				};
			}

			const svgPath = await findFirstMatchingFile(tmpDir, [".svg"]);
			if (!svgPath) {
				return {
					ok: false,
					engine,
					error: "Matplotlib script completed without producing an SVG figure.",
					stdout: outcome.stdout,
					stderr: outcome.stderr,
				};
			}

			const svg = await fs.readFile(/* turbopackIgnore: true */ svgPath, "utf8");
			if (!svg.includes("<svg")) {
				return {
					ok: false,
					engine,
					error: "Produced SVG file does not contain a valid <svg> element.",
					stdout: outcome.stdout,
					stderr: outcome.stderr,
				};
			}

			let previewPngBase64: string;
			const pngPath = path.join(/* turbopackIgnore: true */ tmpDir, "output.png");
			if (await fileExistsNonEmpty(pngPath)) {
				previewPngBase64 = (await fs.readFile(/* turbopackIgnore: true */ pngPath)).toString("base64");
			} else {
				previewPngBase64 = await rasterizeSvgFallback(svg, palette.surface);
			}

			return {
				ok: true,
				engine: "matplotlib_svg",
				svg,
				previewPngBase64,
				stdout: outcome.stdout,
				stderr: outcome.stderr,
			};
		}

		let outcome: SubprocessOutcome;
		let mediaPath: string | null = null;

		if (engine === "matplotlib_animation") {
			await fs.writeFile(path.join(/* turbopackIgnore: true */ tmpDir, "script.py"), code, "utf8");
			await fs.writeFile(path.join(/* turbopackIgnore: true */ tmpDir, "lh_runner.py"), buildRunnerPython("matplotlib_animation"), "utf8");

			outcome = await runIsolatedProcess({
				command: caps.pythonPath,
				args: [path.join(/* turbopackIgnore: true */ tmpDir, "lh_runner.py")],
				cwd: tmpDir,
				env,
				timeoutMs,
				abortSignal,
				onActivity,
			});

			if (outcome.aborted || outcome.timedOut || outcome.launchError || outcome.exitSignal || outcome.exitCode !== 0) {
				return {
					ok: false,
					engine,
					error: formatSubprocessFailure(outcome, timeoutMs, "Matplotlib animation script"),
					stdout: outcome.stdout,
					stderr: outcome.stderr,
				};
			}

			mediaPath = await findFirstMatchingFile(tmpDir, [".mp4", ".webm", ".gif"]);
		} else {
			const scenePath = path.join(/* turbopackIgnore: true */ tmpDir, "scene.py");
			const mediaDir = path.join(/* turbopackIgnore: true */ tmpDir, "media");
			await fs.writeFile(/* turbopackIgnore: true */ scenePath, code, "utf8");
			await fs.mkdir(/* turbopackIgnore: true */ mediaDir, { recursive: true });

			const command = caps.manimPath ?? caps.pythonPath;
			const args = caps.manimPath
				? ["-ql", "--format=mp4", "--media_dir", mediaDir, scenePath]
				: ["-m", "manim", "-ql", "--format=mp4", "--media_dir", mediaDir, scenePath];

			outcome = await runIsolatedProcess({
				command,
				args,
				cwd: tmpDir,
				env,
				timeoutMs,
				abortSignal,
				onActivity,
			});

			if (outcome.aborted || outcome.timedOut || outcome.launchError || outcome.exitSignal || outcome.exitCode !== 0) {
				return {
					ok: false,
					engine,
					error: formatSubprocessFailure(outcome, timeoutMs, "Manim render"),
					stdout: outcome.stdout,
					stderr: outcome.stderr,
				};
			}

			mediaPath = await findManimVideoFile(mediaDir);
		}

		if (!mediaPath) {
			return {
				ok: false,
				engine,
				error: `${engine === "manim" ? "Manim" : "Matplotlib"} script completed without producing an animation file.`,
				stdout: outcome.stdout,
				stderr: outcome.stderr,
			};
		}

		const stat = await fs.stat(/* turbopackIgnore: true */ mediaPath);
		if (stat.size <= 0) {
			return {
				ok: false,
				engine,
				error: "Generated animation file is empty.",
				stdout: outcome.stdout,
				stderr: outcome.stderr,
			};
		}
		if (stat.size > MAX_MEDIA_BYTES) {
			return {
				ok: false,
				engine,
				error: `Generated animation exceeds the ${Math.round(MAX_MEDIA_BYTES / (1024 * 1024))} MiB size limit.`,
				stdout: outcome.stdout,
				stderr: outcome.stderr,
			};
		}

		const ext = path.extname(mediaPath).toLowerCase() as ".mp4" | ".webm" | ".gif";
		const mimeType: VisualMediaAsset["mimeType"] =
			ext === ".webm" ? "video/webm" : ext === ".gif" ? "image/gif" : "video/mp4";

		const extracted =
			ext === ".gif"
				? await extractGifPosterAndKeyframes({
						pythonPath: caps.pythonPath,
						mediaPath,
						tmpDir,
						env,
						abortSignal,
					})
				: caps.ffmpegPath
					? await extractVideoPosterAndKeyframes({
							ffmpegPath: caps.ffmpegPath,
							mediaPath,
							tmpDir,
							env,
							abortSignal,
						})
					: { info: {}, posterPng: null, keyframes: [] };

		if (abortSignal?.aborted) {
			return {
				ok: false,
				engine,
				error: "Aborted.",
				stdout: outcome.stdout,
				stderr: outcome.stderr,
			};
		}

		const stored = await persistVisualMedia({
			sourceMediaPath: mediaPath,
			posterPng: extracted.posterPng,
			ext,
		});

		const media: VisualMediaAsset = {
			file: stored.file,
			mimeType,
			...(stored.posterFile ? { posterFile: stored.posterFile } : {}),
			...(extracted.info.width ? { width: extracted.info.width } : {}),
			...(extracted.info.height ? { height: extracted.info.height } : {}),
			...(extracted.info.durationMs ? { durationMs: extracted.info.durationMs } : {}),
			engine: engine === "manim" ? "manim" : "matplotlib",
			sourceCode: code,
		};

		return {
			ok: true,
			engine: engine === "manim" ? "manim" : "matplotlib_animation",
			media,
			keyframes: extracted.keyframes,
			stdout: outcome.stdout,
			stderr: outcome.stderr,
		};
	} catch (error) {
		return {
			ok: false,
			engine,
			error: error instanceof Error ? error.message : String(error),
			stdout: "",
			stderr: "",
		};
	} finally {
		if (tmpDir) {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

export function resolveVisualMediaFile(file: string): { filePath: string; mimeType: string } | null {
	if (!file || !SAFE_MEDIA_FILE_RE.test(file)) return null;
	const ext = path.extname(file).toLowerCase();
	const mimeType = MIME_BY_EXT[ext];
	if (!mimeType) return null;

	const baseDir = path.resolve(/* turbopackIgnore: true */ PATHS.visualMedia);
	const resolved = path.resolve(/* turbopackIgnore: true */ baseDir, file);
	const relative = path.relative(baseDir, resolved);
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		return null;
	}
	return { filePath: resolved, mimeType };
}
