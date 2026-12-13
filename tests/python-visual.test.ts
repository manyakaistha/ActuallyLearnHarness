import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

// Isolate PATHS.data / PATHS.visualMedia BEFORE any config-loading import.
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-python-visual-test-"));
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = path.join(TMP_DATA, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n", "utf8");

const { PATHS } = await import("../config.ts");
const {
	detectPythonVisualCapabilities,
	resolveVisualMediaFile,
	runPythonVisualScript,
} = await import("../src/server/python-visual.ts");

const DARK_PALETTE = {
	mode: "dark" as const,
	background: "#0f1117",
	surface: "#171a23",
	border: "#2a3040",
	text: "#e6edf3",
	textMuted: "#8b949e",
	accent: "#58a6ff",
	success: "#3fb950",
	warning: "#d29922",
	error: "#f85149",
	code: "#1f2430",
	fontSans: "Inter, system-ui, sans-serif",
	fontMono: "JetBrains Mono, monospace",
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isValidPngBase64(b64: string): boolean {
	if (!b64) return false;
	const buf = Buffer.from(b64, "base64");
	return buf.length > 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

describe("python-visual backend", () => {
	let generatedMp4File: string | undefined;
	let generatedPosterFile: string | undefined;

	it("detectPythonVisualCapabilities detects local python3, matplotlib, and ffmpeg", async () => {
		const caps = await detectPythonVisualCapabilities({ refresh: true });
		assert.equal(caps.available, true);
		assert.ok(caps.pythonPath, "expected pythonPath to be detected");
		assert.equal(caps.matplotlib, true, "expected matplotlib to be detected");
		assert.equal(caps.ffmpeg, true, "expected ffmpeg to be detected");
		assert.ok(caps.ffmpegPath, "expected ffmpegPath to be detected");

		// Cached call returns equal capabilities
		const cached = await detectPythonVisualCapabilities();
		assert.deepEqual(cached, caps);
	});

	it("runPythonVisualScript (matplotlib_svg) produces a real SVG and PNG preview", async () => {
		const activityLines: string[] = [];
		const result = await runPythonVisualScript({
			engine: "matplotlib_svg",
			palette: DARK_PALETTE,
			onActivity: (line) => activityLines.push(line),
			code: `
import numpy as np
import matplotlib.pyplot as plt
import lh_theme

x = np.linspace(0, 2 * np.pi, 100)
fig, ax = plt.subplots(figsize=(5, 3))
lh_theme.apply_theme(plt, fig=fig, ax=ax, transparent=True)
ax.plot(x, np.sin(x), label="sin(x)")
ax.set_title("Sine Wave")
ax.legend()
print("svg_plot_done")
`,
		});

		assert.equal(result.ok, true, result.ok ? "" : result.error);
		if (!result.ok || result.engine !== "matplotlib_svg") return;

		assert.ok(result.svg.includes("<svg"), "expected valid SVG markup");
		assert.ok(result.svg.includes("Sine Wave") || result.svg.includes("</svg>"), "expected rendered SVG content");
		assert.ok(isValidPngBase64(result.previewPngBase64), "expected valid PNG preview bytes");
		assert.ok(result.stdout.includes("svg_plot_done"), "expected captured stdout");
		assert.ok(activityLines.some((l) => l.includes("svg_plot_done")), "expected activity callback line");

		// Also verify @resvg/resvg-js fallback when script saves LH_OUTPUT_SVG and closes fig
		const resvgFallback = await runPythonVisualScript({
			engine: "matplotlib_svg",
			palette: DARK_PALETTE,
			code: `
import matplotlib.pyplot as plt
import lh_theme

fig, ax = plt.subplots(figsize=(4, 2.5))
lh_theme.apply_theme(plt, fig=fig, ax=ax, transparent=True)
ax.plot([0, 1, 2], [0, 1, 0])
fig.savefig(lh_theme.LH_OUTPUT_SVG, format="svg", bbox_inches="tight", transparent=True)
plt.close(fig)
`,
		});
		assert.equal(resvgFallback.ok, true, resvgFallback.ok ? "" : resvgFallback.error);
		if (resvgFallback.ok && resvgFallback.engine === "matplotlib_svg") {
			assert.ok(resvgFallback.svg.includes("<svg"));
			assert.ok(isValidPngBase64(resvgFallback.previewPngBase64), "expected resvg-rendered PNG preview");
		}
	});

	it("runPythonVisualScript (matplotlib_animation) renders a real MP4, poster PNG, and 3 PNG keyframes", async () => {
		const result = await runPythonVisualScript({
			engine: "matplotlib_animation",
			palette: DARK_PALETTE,
			code: `
import numpy as np
import matplotlib.pyplot as plt
from matplotlib.animation import FuncAnimation
import lh_theme

fig, ax = plt.subplots(figsize=(4.1, 3.1))
lh_theme.apply_theme(plt, fig=fig, ax=ax, transparent=False)
x = np.linspace(0, 2 * np.pi, 80)
(line,) = ax.plot(x, np.sin(x), color=lh_theme.LH_ACCENT, lw=2)
ax.set_ylim(-1.2, 1.2)
ax.set_title("Traveling Wave")

def update(frame):
    line.set_ydata(np.sin(x + frame * 0.2))
    return (line,)

anim = FuncAnimation(fig, update, frames=24, interval=50, blit=True)
lh_theme.save_animation(anim, fps=24, dpi=100)
`,
		});

		assert.equal(result.ok, true, result.ok ? "" : result.error);
		if (!result.ok || result.engine !== "matplotlib_animation") return;

		assert.equal(result.media.engine, "matplotlib");
		assert.equal(result.media.mimeType, "video/mp4");
		assert.ok(result.media.file.endsWith(".mp4"));
		assert.ok(result.media.posterFile?.endsWith(".poster.png"));
		assert.ok((result.media.width ?? 0) > 0, "expected positive video width");
		assert.ok((result.media.height ?? 0) > 0, "expected positive video height");
		assert.ok((result.media.durationMs ?? 0) > 0, "expected positive durationMs");

		const mediaOnDisk = path.join(PATHS.visualMedia, result.media.file);
		const mediaStat = await fsPromises.stat(mediaOnDisk);
		assert.ok(mediaStat.size > 1000, "expected non-trivial MP4 file size on disk");

		const posterOnDisk = path.join(PATHS.visualMedia, result.media.posterFile!);
		const posterBytes = await fsPromises.readFile(posterOnDisk);
		assert.ok(posterBytes.subarray(0, 8).equals(PNG_MAGIC), "expected valid poster PNG on disk");

		assert.equal(result.keyframes.length, 3, "expected 3 verification keyframes");
		for (const kf of result.keyframes) {
			assert.ok(kf.label.length > 0);
			assert.ok(isValidPngBase64(kf.pngBase64), `expected valid PNG for keyframe ${kf.label}`);
		}

		generatedMp4File = result.media.file;
		generatedPosterFile = result.media.posterFile;
	});

	it("resolveVisualMediaFile validates safe filenames and rejects traversal", () => {
		assert.equal(resolveVisualMediaFile("../secret.mp4"), null);
		assert.equal(resolveVisualMediaFile("sub/file.mp4"), null);
		assert.equal(resolveVisualMediaFile("file.exe"), null);
		assert.equal(resolveVisualMediaFile("bad..name.mp4"), null);

		const okVideo = resolveVisualMediaFile("abc-123_XYZ.mp4");
		assert.ok(okVideo);
		assert.equal(okVideo.mimeType, "video/mp4");
		assert.equal(okVideo.filePath, path.join(path.resolve(PATHS.visualMedia), "abc-123_XYZ.mp4"));

		const okPoster = resolveVisualMediaFile("abc-123_XYZ.poster.png");
		assert.ok(okPoster);
		assert.equal(okPoster.mimeType, "image/png");
	});

	it("GET /api/visual-media/[file] serves 200, 206 Range slices, 400 on traversal, and 404 on missing", async () => {
		assert.ok(generatedMp4File, "expected MP4 generated in previous test");
		assert.ok(generatedPosterFile, "expected poster generated in previous test");

		const { GET } = await import("../app/api/visual-media/[file]/route.ts");

		// 1. Full 200 OK
		const fullRes = await GET(new Request(`http://test/api/visual-media/${generatedMp4File}`), {
			params: Promise.resolve({ file: generatedMp4File }),
		});
		assert.equal(fullRes.status, 200);
		assert.equal(fullRes.headers.get("content-type"), "video/mp4");
		assert.equal(fullRes.headers.get("accept-ranges"), "bytes");
		assert.equal(fullRes.headers.get("x-content-type-options"), "nosniff");
		const fullBytes = Buffer.from(await fullRes.arrayBuffer());
		assert.equal(Number(fullRes.headers.get("content-length")), fullBytes.length);

		// 2. Partial 206 Range request
		const rangeRes = await GET(
			new Request(`http://test/api/visual-media/${generatedMp4File}`, {
				headers: { Range: "bytes=0-63" },
			}),
			{ params: Promise.resolve({ file: generatedMp4File }) },
		);
		assert.equal(rangeRes.status, 206);
		assert.equal(rangeRes.headers.get("content-range"), `bytes 0-63/${fullBytes.length}`);
		assert.equal(rangeRes.headers.get("content-length"), "64");
		assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
		const sliceBytes = Buffer.from(await rangeRes.arrayBuffer());
		assert.deepEqual(sliceBytes, fullBytes.subarray(0, 64));

		// 3. Poster PNG served cleanly
		const posterRes = await GET(new Request(`http://test/api/visual-media/${generatedPosterFile}`), {
			params: Promise.resolve({ file: generatedPosterFile }),
		});
		assert.equal(posterRes.status, 200);
		assert.equal(posterRes.headers.get("content-type"), "image/png");

		// 4. Reject path traversal with 400
		const badRes = await GET(new Request("http://test/api/visual-media/..%2Fsecret.mp4"), {
			params: Promise.resolve({ file: "../secret.mp4" }),
		});
		assert.equal(badRes.status, 400);

		// 5. Missing file returns 404
		const missingRes = await GET(new Request("http://test/api/visual-media/does-not-exist.mp4"), {
			params: Promise.resolve({ file: "does-not-exist.mp4" }),
		});
		assert.equal(missingRes.status, 404);

		// 6. Out-of-bounds range returns 416
		const oobRes = await GET(
			new Request(`http://test/api/visual-media/${generatedMp4File}`, {
				headers: { Range: `bytes=${fullBytes.length + 100}-` },
			}),
			{ params: Promise.resolve({ file: generatedMp4File }) },
		);
		assert.equal(oobRes.status, 416);
	});

	it("GET /api/visual-media/capabilities returns detected capabilities JSON", async () => {
		const { GET } = await import("../app/api/visual-media/capabilities/route.ts");
		const res = await GET(new Request("http://test/api/visual-media/capabilities"));
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("cache-control"), "no-store");
		const json = (await res.json()) as { available: boolean; matplotlib: boolean; ffmpeg: boolean };
		assert.equal(json.available, true);
		assert.equal(json.matplotlib, true);
		assert.equal(json.ffmpeg, true);
	});

	it("returns { ok: false } cleanly on syntax errors, missing output, timeout, and abort", async () => {
		const syntaxErr = await runPythonVisualScript({
			engine: "matplotlib_svg",
			palette: DARK_PALETTE,
			code: "def broken(:\n    pass\n",
		});
		assert.equal(syntaxErr.ok, false);
		if (!syntaxErr.ok) {
			assert.ok(syntaxErr.stderr.includes("SyntaxError") || syntaxErr.error.includes("failed"));
		}

		const noOutput = await runPythonVisualScript({
			engine: "matplotlib_svg",
			palette: DARK_PALETTE,
			code: "x = 1 + 1\n",
		});
		assert.equal(noOutput.ok, false);

		const timedOut = await runPythonVisualScript({
			engine: "matplotlib_svg",
			palette: DARK_PALETTE,
			timeoutMs: 250,
			code: "import time\ntime.sleep(10)\n",
		});
		assert.equal(timedOut.ok, false);
		if (!timedOut.ok) {
			assert.ok(timedOut.error.toLowerCase().includes("timeout"));
		}

		const ac = new AbortController();
		setTimeout(() => ac.abort(), 150);
		const aborted = await runPythonVisualScript({
			engine: "matplotlib_svg",
			palette: DARK_PALETTE,
			abortSignal: ac.signal,
			code: "import time\ntime.sleep(10)\n",
		});
		assert.equal(aborted.ok, false);
		if (!aborted.ok) {
			assert.ok(aborted.error.toLowerCase().includes("abort"));
		}

		const caps = await detectPythonVisualCapabilities();
		if (!caps.manim) {
			const manimUnavailable = await runPythonVisualScript({
				engine: "manim",
				palette: DARK_PALETTE,
				code: "from manim import *\n",
			});
			assert.equal(manimUnavailable.ok, false);
			if (!manimUnavailable.ok) {
				assert.ok(manimUnavailable.error.includes("Manim is not installed"));
			}
		}
	});
});
