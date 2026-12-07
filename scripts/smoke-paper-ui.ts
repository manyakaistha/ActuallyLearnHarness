/**
 * End-to-end headless browser smoke for Research Paper mode UI (R3).
 * Seeds an isolated LH_DATA_DIR with a parseDossier-validated paper fixture +
 * 2 page PNGs + index.json, runs `next dev`, exercises /chat/new Paper mode,
 * session creation, Paper chip & panel tabs (Figures, Equations, Claims,
 * Outline, page viewer), captures screenshots, and asserts 0 console/page errors.
 *
 * Usage: npx tsx scripts/smoke-paper-ui.ts [screenshot-dir]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";
import puppeteer from "puppeteer-core";
import { CURRENT_CHAT_VERSION } from "../src/core/contracts/chat.ts";
import { parseDossier, type PaperIndex } from "../src/core/contracts/paper.ts";

const root = path.resolve(import.meta.dirname, "..");
const evidenceDir = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), "lh-paper-ui-e2e"));
fs.mkdirSync(evidenceDir, { recursive: true });

const tmpBase = fs.existsSync("/Volumes/1700 APFS/PERSONAL_PROGRAMMING_PROJECTS")
	? "/Volumes/1700 APFS/PERSONAL_PROGRAMMING_PROJECTS"
	: os.tmpdir();
const home = fs.mkdtempSync(path.join(tmpBase, ".lh-paper-e2e-"));
const nextDir = path.join(root, ".next");
const nextCacheDir = path.join(nextDir, "dev", "cache");
const nextCacheTarget = path.join(home, "next-cache");
let createdNextDir = false;
if (!fs.existsSync(nextDir)) {
	fs.mkdirSync(path.join(nextDir, "dev"), { recursive: true });
	fs.mkdirSync(nextCacheTarget, { recursive: true });
	fs.symlinkSync(nextCacheTarget, nextCacheDir);
	createdNextDir = true;
}
const dataDir = path.join(home, "data");
const authDir = path.join(home, "auth");
const authFile = path.join(authDir, "auth.json");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(authDir, { recursive: true });
fs.writeFileSync(authFile, "{}\n");

const PAPER_ID = "a1b2c3d4e5f60718";
const paperDir = path.join(dataDir, "papers", PAPER_ID);
fs.mkdirSync(path.join(paperDir, "pages"), { recursive: true });

const dossier = parseDossier({
	meta: {
		title: "Attention Is All You Need",
		authors: ["Ashish Vaswani", "Noam Shazeer", "Niki Parmar"],
		year: 2017,
		venue: "NeurIPS",
		arxivId: "1706.03762v7",
	},
	problem: {
		gap: "Recurrent models process tokens sequentially, preventing parallelization within training examples.",
		priorApproaches: ["LSTM", "GRU", "ConvS2S"],
		whyTheyFail: "Long-range dependencies require O(n) sequential operations across sequence length n.",
		page: 1,
	},
	insight: "Replace recurrence entirely with multi-head self-attention for O(1) path length between any two positions.",
	claims: [
		{
			id: "C1",
			text: "The Transformer achieves 28.4 BLEU on WMT 2014 English-to-German translation.",
			kind: "main",
			evidence: ["E1", "A1"],
			page: 1,
			quote: "achieves 28.4 BLEU on the WMT 2014 English-to-German translation task",
		},
		{
			id: "C2",
			text: "Multi-head attention jointly attends to different representation subspaces.",
			kind: "supporting",
			evidence: ["A1"],
			page: 2,
		},
	],
	prerequisites: [
		{ id: "P1", concept: "Scaled dot-product", whyNeeded: "Scores query-key similarity without saturating softmax.", depth: "basic", page: 2 },
	],
	figures: [
		{
			id: "F1",
			label: "Figure 1",
			caption: "The Transformer - model architecture.",
			page: 2,
			image: "pages/p-002.png",
			showsWhat: "Left encoder stack and right decoder stack connected by cross-attention.",
			howToRead: "Follow inputs upward through positional encoding, attention, and feed-forward sublayers.",
		},
	],
	glossary: [
		{ term: "Self-attention", meaning: "Relating positions of a single sequence to compute a representation.", page: 1 },
	],
	components: [
		{
			id: "M1",
			name: "Scaled Dot-Product Attention",
			does: "Maps a query and key-value pairs to an output.",
			inputs: "Q, K, V matrices",
			outputs: "Weighted value representation",
			whyNeeded: "Dividing by sqrt(d_k) keeps dot products in a well-behaved softmax gradient region.",
			alternatives: ["Additive attention"],
			equations: ["Q1"],
			page: 2,
		},
	],
	equations: [
		{
			id: "Q1",
			label: "(1)",
			latex: "\\text{Attention}(Q, K, V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V",
			page: 2,
			role: "Scaled dot-product attention weighting function.",
			symbols: [
				{ sym: "Q", meaning: "Packed query matrix", shape: "n \\times d_k" },
				{ sym: "K", meaning: "Packed key matrix", shape: "m \\times d_k" },
				{ sym: "V", meaning: "Packed value matrix", shape: "m \\times d_v" },
				{ sym: "d_k", meaning: "Dimension of queries and keys" },
			],
			confidence: "high",
		},
	],
	experiments: [
		{
			id: "E1",
			setup: "WMT 2014 English-to-German",
			baselines: ["ByteNet", "ConvS2S"],
			metric: "BLEU",
			headlineNumbers: "28.4",
			supports: ["C1"],
			page: 2,
		},
	],
	ablations: [
		{
			id: "A1",
			removed: "Single-head vs 8-head attention",
			effect: "0.9 BLEU drop",
			mechanism: "Single head averages incompatible subspace alignments.",
			page: 2,
		},
	],
	limitations: [
		{ id: "L1", text: "Self-attention complexity is quadratic in sequence length.", stated: true, page: 2 },
	],
	status: "ready",
	notices: [],
	builtAt: "2026-12-07T12:00:00.000Z",
});

const index: PaperIndex = {
	pageCount: 2,
	outline: [
		{ heading: "1 Introduction", level: 1, page: 1 },
		{ heading: "3 Model Architecture", level: 1, page: 2 },
		{ heading: "3.2 Attention", level: 2, page: 2 },
	],
	references: [
		{ kind: "figure", number: "1", label: "Figure 1", page: 2, caption: "The Transformer - model architecture.", captioned: true },
	],
	imageOnlyPages: [],
};

function renderPagePng(pageNumber: number, heading: string, detail: string): Buffer {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="680" viewBox="0 0 520 680">
		<rect width="520" height="680" fill="#ffffff"/>
		<rect x="24" y="24" width="472" height="632" fill="none" stroke="#d4d4d8" stroke-width="2"/>
		<text x="48" y="76" font-family="Helvetica, Arial, sans-serif" font-size="22" font-weight="bold" fill="#18181b">Attention Is All You Need</text>
		<text x="48" y="108" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#52525b">Page ${pageNumber} — ${heading}</text>
		<rect x="48" y="148" width="424" height="220" rx="8" fill="#f4f4f5" stroke="#a1a1aa" stroke-width="1.5"/>
		<text x="260" y="262" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="18" fill="#27272a">${detail}</text>
		<line x1="48" y1="410" x2="472" y2="410" stroke="#e4e4e7" stroke-width="1.5"/>
		<line x1="48" y1="440" x2="420" y2="440" stroke="#e4e4e7" stroke-width="1.5"/>
		<line x1="48" y1="470" x2="450" y2="470" stroke="#e4e4e7" stroke-width="1.5"/>
	</svg>`;
	return Buffer.from(new Resvg(svg).render().asPng());
}

fs.writeFileSync(path.join(paperDir, "dossier.json"), JSON.stringify(dossier, null, 2));
fs.writeFileSync(path.join(paperDir, "index.json"), JSON.stringify(index, null, 2));
fs.writeFileSync(path.join(paperDir, "pages", "p-001.png"), renderPagePng(1, "Introduction", "Problem: Sequential Recurrence Bottleneck"));
fs.writeFileSync(path.join(paperDir, "pages", "p-002.png"), renderPagePng(2, "Model Architecture", "Figure 1: Encoder-Decoder Self-Attention"));

const chatsDir = path.join(dataDir, "chats");
fs.mkdirSync(chatsDir, { recursive: true });
const SEEDED_CHAT_ID = "chat_paper_e2e";
fs.writeFileSync(
	path.join(chatsDir, `${SEEDED_CHAT_ID}.json`),
	JSON.stringify(
		{
			id: SEEDED_CHAT_ID,
			title: "Attention Is All You Need",
			createdAt: "2026-12-07T12:00:00.000Z",
			updatedAt: "2026-12-07T12:00:00.000Z",
			kind: "teach",
			paper: { id: PAPER_ID, title: dossier.meta.title },
			messages: [
				{
					id: "m_1",
					role: "assistant",
					content: [{ type: "text", text: "Let us study **Attention Is All You Need**. Before looking at the architecture, what bottleneck in RNNs makes parallel training hard?" }],
					api: "openai-completions",
					provider: "fixture",
					model: "synthetic",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: Date.now(),
				},
			],
			version: CURRENT_CHAT_VERSION,
		},
		null,
		"\t",
	),
);

// Mock Google Fonts stylesheet so offline / headless runs do not hit network errors.
const require = createRequire(import.meta.url);
const { getFontAxes } = require("next/dist/compiled/@next/font/dist/google/get-font-axes.js") as {
	getFontAxes: (family: string, axes: string[], styles: string[]) => unknown;
};
const { getGoogleFontsUrl } = require("next/dist/compiled/@next/font/dist/google/get-google-fonts-url.js") as {
	getGoogleFontsUrl: (family: string, axes: unknown, display: string) => string;
};
const fonts = Object.fromEntries(
	["JetBrains Mono", "Source Sans 3"].map((family) => [
		getGoogleFontsUrl(family, getFontAxes(family, ["variable"], ["normal"]), "swap"),
		`@font-face { font-family: '${family}'; src: local('Arial'); font-weight: 100 900; }`,
	]),
);
const fontsFile = path.join(home, "fonts.cjs");
fs.writeFileSync(fontsFile, `module.exports = ${JSON.stringify(fonts)};\n`);

const listener = net.createServer();
listener.listen(0, "127.0.0.1");
await once(listener, "listening");
const port = (listener.address() as net.AddressInfo).port;
await new Promise<void>((resolve) => listener.close(() => resolve()));
const origin = `http://127.0.0.1:${port}`;

const env: NodeJS.ProcessEnv = {
	...process.env,
	HOME: home,
	TMPDIR: home,
	NODE_ENV: "development",
	LH_DATA_DIR: dataDir,
	LH_AUTH_FILE: authFile,
	LH_IGNORE_ENV_KEYS: "1",
	NEXT_TELEMETRY_DISABLED: "1",
	NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fontsFile,
};
delete env.LH_DATA_CONFIG_FILE;

const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(port)], {
	cwd: root,
	env,
	stdio: ["ignore", "pipe", "pipe"],
});

let logs = "";
const capture = (chunk: Buffer) => {
	logs = (logs + chunk.toString("utf8")).slice(-24_000);
};
server.stdout.on("data", capture);
server.stderr.on("data", capture);

let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
const pageErrors: string[] = [];
const consoleErrors: string[] = [];
const failedResponses: Array<{ url: string; status: number }> = [];

try {
	await new Promise<void>((resolve, reject) => {
		const deadline = setTimeout(() => reject(new Error(`App startup timed out:\n${logs}`)), 90_000);
		const onData = () => {
			if (logs.includes("Ready in")) {
				clearTimeout(deadline);
				server.stdout.off("data", onData);
				resolve();
			}
		};
		server.stdout.on("data", onData);
		server.once("exit", (code) => {
			clearTimeout(deadline);
			reject(new Error(`App exited early (${code}):\n${logs}`));
		});
		onData();
	});

	browser = await puppeteer.launch({
		executablePath: process.env.LH_TEST_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		headless: true,
		userDataDir: path.join(home, "browser"),
		env,
		args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking", "--disable-sync", "--no-first-run"],
	});

	const page = await browser.newPage();
	await page.setViewport({ width: 1440, height: 1000 });
	page.setDefaultTimeout(120_000);
	page.on("pageerror", (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
	page.on("console", (msg) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	});
	page.on("response", (res) => {
		if (res.status() >= 400) failedResponses.push({ url: res.url(), status: res.status() });
	});

	const model = {
		id: "synthetic",
		name: "Synthetic (no calls)",
		provider: "fixture",
		input: ["text"],
		reasoning: false,
		supportedLevels: ["off"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	};
	const slot = { model: { provider: model.provider, id: model.id }, thinkingLevel: "off" };
	const catalog = {
		models: [model],
		providers: [{ id: "fixture", label: "Fixture", keyPresent: true }],
		defaults: null,
		slots: { strong: slot, cheap: slot, vision: slot },
		rolePins: {},
	};

	const createdBodies: Array<{ title?: string; paper?: { id: string; title: string } }> = [];
	const chatPosts: Array<{ chatId?: string; input?: { text?: string } }> = [];

	await page.setRequestInterception(true);
	page.on("request", async (request) => {
		try {
			const url = new URL(request.url());
			if (url.origin !== origin) {
				await request.abort();
				return;
			}
			if (url.pathname === "/api/models") {
				await request.respond({ status: 200, contentType: "application/json", body: JSON.stringify(catalog) });
				return;
			}
			if (url.pathname === "/api/chats" && request.method() === "POST") {
				createdBodies.push(JSON.parse(request.postData() || "{}"));
			}
			if (url.pathname === "/api/chat" && request.method() === "POST") {
				chatPosts.push(JSON.parse(request.postData() || "{}"));
				await request.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
				return;
			}
			if (/^\/api\/chats\/[^/]+\/stream$/.test(url.pathname)) {
				await request.respond({ status: 200, contentType: "text/event-stream", body: "" });
				return;
			}
			await request.continue();
		} catch (err) {
			if (!/Target closed|Session closed|Invalid InterceptionId/.test(String(err))) {
				pageErrors.push(String(err));
			}
		}
	});

	// 1. Open /chat/new, choose Paper mode, select the seeded paper, screenshot.
	await page.goto(`${origin}/chat/new`, { waitUntil: "domcontentloaded", timeout: 120_000 });
	await page.waitForSelector('select[aria-label="Session mode"]');
	await page.waitForFunction(() => Object.keys(document.querySelector('select[aria-label="Session mode"]') ?? {}).some((k) => k.startsWith("__reactProps")));

	await page.select('select[aria-label="Session mode"]', "paper");
	await page.waitForSelector('[data-testid="paper-draft-card"]');
	await page.waitForSelector(`[data-testid="paper-existing-item-${PAPER_ID}"]`);
	await page.click(`[data-testid="paper-existing-item-${PAPER_ID}"]`);
	await page.click('[data-testid="paper-goal-understand"]');
	await page.waitForSelector(`[data-testid="paper-existing-item-${PAPER_ID}"][aria-checked="true"]`);

	const newSessionShot = path.join(evidenceDir, "new-session-paper.png");
	await page.screenshot({ path: newSessionShot });

	// 2. Create the session via the Paper start button and confirm POST /api/chats carried paper: { id, title }.
	await Promise.all([
		page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 60_000 }),
		page.click('[data-testid="paper-start-button"]'),
	]);
	assert.equal(createdBodies.length, 1);
	assert.deepEqual(createdBodies[0]?.paper, { id: PAPER_ID, title: dossier.meta.title });
	assert.match(createdBodies[0]?.title ?? "", /understand/i);

	// Navigate to the seeded paper session (since R2's POST /api/chats persistence lands separately),
	// verifying Sidebar Paper badge + Paper header chip + Paper panel.
	await page.goto(`${origin}/chat/${SEEDED_CHAT_ID}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
	await page.waitForSelector('[data-testid="paper-chip"]');
	await page.waitForSelector('[data-testid="session-paper-badge"]');

	await page.click('[data-testid="paper-chip"]');
	await page.waitForSelector('[data-testid="paper-panel"]');
	await page.waitForSelector('[data-testid="paper-outline-tab"]');
	assert.equal(
		await page.$eval('[data-testid="paper-page-indicator"]', (el) => el.textContent?.trim()),
		"1 / 2",
	);

	// 3. Figures tab + thumbnail loaded + screenshot.
	await page.click('[data-testid="paper-tab-figures"]');
	await page.waitForSelector('[data-testid="paper-figure-card-F1"] img');
	await page.waitForFunction(() => {
		const img = document.querySelector<HTMLImageElement>('[data-testid="paper-figure-card-F1"] img');
		return Boolean(img && img.complete && img.naturalWidth > 0);
	});
	const figuresShot = path.join(evidenceDir, "paper-panel-figures.png");
	await page.screenshot({ path: figuresShot });

	// 4. Equations tab + KaTeX rendered + screenshot.
	await page.click('[data-testid="paper-tab-equations"]');
	await page.waitForSelector('[data-testid="paper-equation-math-Q1"] .katex');
	const equationsShot = path.join(evidenceDir, "paper-panel-equations.png");
	await page.screenshot({ path: equationsShot });

	// 5. Claims tab check + page viewer prev/next + click figure walkthrough.
	await page.click('[data-testid="paper-tab-claims"]');
	await page.waitForSelector('[data-testid="paper-claim-C1"]');
	await page.click('[data-testid="paper-page-next"]');
	assert.equal(
		await page.$eval('[data-testid="paper-page-indicator"]', (el) => el.textContent?.trim()),
		"2 / 2",
	);

	await page.click('[data-testid="paper-tab-figures"]');
	await page.click('[data-testid="paper-figure-card-F1"]');
	await page.waitForFunction(() => !document.querySelector('[data-testid="paper-panel"]'));
	for (let i = 0; i < 40 && !chatPosts.some((p) => p.chatId === SEEDED_CHAT_ID && p.input?.text === "Walk me through Figure 1"); i++) {
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.ok(
		chatPosts.some((p) => p.chatId === SEEDED_CHAT_ID && p.input?.text === "Walk me through Figure 1"),
		`Expected Figure 1 walkthrough message in /api/chat posts, got: ${JSON.stringify(chatPosts)}`,
	);

	const nonFaviconFailures = failedResponses.filter((r) => new URL(r.url).pathname !== "/favicon.ico");
	assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join("; ")}`);
	assert.deepEqual(nonFaviconFailures, [], `Unexpected HTTP >=400 responses: ${JSON.stringify(nonFaviconFailures)}`);
	const nonFaviconConsoleErrors = failedResponses.length === consoleErrors.length && nonFaviconFailures.length === 0 ? [] : consoleErrors;
	assert.deepEqual(nonFaviconConsoleErrors, [], `Unexpected console errors: ${nonFaviconConsoleErrors.join("; ")}`);

	console.log(
		JSON.stringify(
			{
				ok: true,
				paperId: PAPER_ID,
				createdPaperPayload: createdBodies[0]?.paper,
				walkthroughSent: true,
				pageErrors,
				consoleErrors: nonFaviconConsoleErrors,
				ignoredFavicon404Count: failedResponses.length - nonFaviconFailures.length,
				screenshots: [newSessionShot, figuresShot, equationsShot],
			},
			null,
			2,
		),
	);
} catch (error) {
	console.error("E2E FAILED:", error);
	console.error("PAGE ERRORS:", pageErrors);
	console.error("CONSOLE ERRORS:", consoleErrors);
	console.error("FAILED RESPONSES:", failedResponses);
	console.error("SERVER LOGS:\n", logs);
	throw error;
} finally {
	await browser?.close().catch(() => {});
	server.kill("SIGTERM");
	await Promise.race([once(server, "exit"), new Promise((r) => setTimeout(r, 5000))]);
	if (createdNextDir && fs.existsSync(nextDir)) fs.rmSync(nextDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
