import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { renderWithInteractionLayers } from "./interaction-layer-render.tsx";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";
import { DraftShell, startDraftSession } from "../components/new-session.tsx";
import { PaperDraftCard, resolvePaperForSession, validatePaperDraftInput, type PaperDraftState } from "../components/paper-new-session.tsx";
import { PaperPanel, type PaperPanelData } from "../components/paper-panel.tsx";
import { SessionRow } from "../components/sidebar.tsx";
import { ChainTableBody } from "../components/chain-table.tsx";
import { Chat } from "../components/chat.tsx";
import {
	buildPaperOpeningMessage,
	coveredPaperItemIds,
	parseClientArxivInput,
	parseDossier,
	studyPaperHref,
	type ChatListItem,
	type Dossier,
	type PaperEntry,
	type PaperIndex,
} from "../src/core/index.ts";

const PAPER_ID = "0123456789abcdef";

const FIXTURE_DOSSIER_RAW = {
	meta: {
		title: "Attention Is All You Need",
		authors: ["Ashish Vaswani", "Noam Shazeer"],
		year: 2017,
		venue: "NeurIPS",
		arxivId: "1706.03762v7",
	},
	problem: {
		gap: "Recurrent sequence models cannot parallelize across sequence length.",
		priorApproaches: ["LSTM", "ConvS2S"],
		whyTheyFail: "Sequential hidden-state dependence limits parallel training and long-range path length.",
		page: 1,
	},
	insight: "Self-attention connects every token pair in O(1) sequential operations.",
	claims: [
		{
			id: "C1",
			text: "Transformer reaches 28.4 BLEU on WMT14 En-De with lower training cost.",
			kind: "main",
			evidence: ["E1", "A1"],
			page: 1,
			quote: "achieves 28.4 BLEU on the WMT 2014 English-to-German translation task",
		},
		{
			id: "C2",
			text: "Multi-head attention attends to information from different representation subspaces.",
			kind: "supporting",
			evidence: ["A1"],
			page: 4,
		},
	],
	prerequisites: [
		{ id: "P1", concept: "Dot-product similarity", whyNeeded: "Scores query-key compatibility.", depth: "basic", page: 3 },
	],
	figures: [
		{
			id: "F1",
			label: "Figure 1",
			caption: "The Transformer model architecture.",
			page: 2,
			image: "pages/p-002.png",
			showsWhat: "Encoder and decoder stacks with multi-head attention and residual connections.",
			howToRead: "Read bottom-to-top from input embeddings to output probabilities.",
		},
	],
	glossary: [
		{ term: "Self-attention", meaning: "Attention relating positions of a single sequence.", page: 2 },
	],
	components: [
		{
			id: "M1",
			name: "Scaled Dot-Product Attention",
			does: "Computes weighted value sums using scaled query-key dot products.",
			inputs: "Queries Q, keys K, values V",
			outputs: "Context vectors",
			whyNeeded: "Prevents softmax saturation at large key dimensions.",
			alternatives: ["Additive attention"],
			equations: ["Q1"],
			page: 4,
		},
	],
	equations: [
		{
			id: "Q1",
			label: "(1)",
			latex: "\\text{Attention}(Q, K, V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V",
			page: 4,
			role: "Core attention weighting formula.",
			symbols: [
				{ sym: "Q", meaning: "Query matrix", shape: "n \\times d_k" },
				{ sym: "d_k", meaning: "Key dimension" },
			],
			confidence: "high",
		},
	],
	experiments: [
		{
			id: "E1",
			setup: "WMT 2014 English-to-German translation",
			baselines: ["ByteNet", "ConvS2S"],
			metric: "BLEU",
			headlineNumbers: "28.4",
			supports: ["C1"],
			page: 8,
		},
	],
	ablations: [
		{
			id: "A1",
			removed: "Multiple attention heads (reduced to 1 head)",
			effect: "0.9 BLEU drop",
			mechanism: "Single head averages out incompatible subspace patterns.",
			page: 9,
		},
	],
	limitations: [
		{ id: "L1", text: "Quadratic complexity in sequence length.", stated: true, page: 6 },
	],
	status: "ready",
	notices: [],
	builtAt: "2026-12-07T12:00:00.000Z",
};

const FIXTURE_DOSSIER: Dossier = parseDossier(FIXTURE_DOSSIER_RAW);

const FIXTURE_INDEX: PaperIndex = {
	pageCount: 4,
	outline: [
		{ heading: "1 Introduction", level: 1, page: 1 },
		{ heading: "3 Model Architecture", level: 1, page: 2 },
		{ heading: "3.2 Attention", level: 2, page: 4 },
	],
	references: [],
	imageOnlyPages: [],
};

const FIXTURE_ENTRY: PaperEntry = {
	id: PAPER_ID,
	title: FIXTURE_DOSSIER.meta.title,
	status: "ready",
	pageCount: 4,
	builtAt: FIXTURE_DOSSIER.builtAt,
	notices: [],
};

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
beforeEach(() => {
	const data = new Map<string, string>();
	Object.defineProperty(globalThis, "sessionStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => data.get(key) ?? null,
			setItem: (key: string, value: string) => { data.set(key, value); },
			removeItem: (key: string) => { data.delete(key); },
		},
	});
});
afterEach(() => {
	if (originalStorage) Object.defineProperty(globalThis, "sessionStorage", originalStorage);
	else Reflect.deleteProperty(globalThis, "sessionStorage");
});

describe("Paper mode new-session validation and rendering", () => {
	it("validates arXiv inputs and requires a PDF file on the upload tab", () => {
		assert.deepEqual(parseClientArxivInput("1706.03762v7"), { ok: true, arxivId: "1706.03762v7" });
		assert.deepEqual(parseClientArxivInput("https://arxiv.org/abs/1706.03762"), { ok: true, arxivId: "1706.03762" });
		assert.deepEqual(parseClientArxivInput("https://arxiv.org/pdf/1706.03762v7.pdf"), { ok: true, arxivId: "1706.03762v7" });
		assert.equal(parseClientArxivInput("http://arxiv.org/abs/1706.03762").ok, false);
		assert.equal(parseClientArxivInput("https://example.com/abs/1706.03762").ok, false);
		assert.equal(parseClientArxivInput("not-an-arxiv-id").ok, false);

		assert.equal(validatePaperDraftInput({ tab: "upload", papers: [], selectedPaperId: "", file: null, arxivInput: "" }).ok, false);
		assert.equal(validatePaperDraftInput({ tab: "arxiv", papers: [], selectedPaperId: "", file: null, arxivInput: "bad" }).ok, false);
		assert.equal(validatePaperDraftInput({ tab: "arxiv", papers: [], selectedPaperId: "", file: null, arxivInput: "1706.03762v7" }).ok, true);
		assert.equal(validatePaperDraftInput({ tab: "existing", papers: [FIXTURE_ENTRY], selectedPaperId: "", file: null, arxivInput: "" }).ok, false);
		assert.equal(validatePaperDraftInput({ tab: "existing", papers: [FIXTURE_ENTRY], selectedPaperId: PAPER_ID, file: null, arxivInput: "" }).ok, true);
	});

	it("renders Paper mode in DraftShell with inline status, notices, and goal controls", () => {
		const buildingPaper: PaperEntry = {
			id: PAPER_ID,
			title: "Building Paper",
			status: "building",
			pageCount: 12,
			builtAt: "2026-12-07T12:00:00.000Z",
			notices: ["Image-only page 7 skipped"],
		};
		const state: PaperDraftState = {
			tab: "existing",
			papers: [buildingPaper],
			selectedPaperId: PAPER_ID,
			file: null,
			arxivInput: "",
			goal: "understand",
		};
		const html = renderWithInteractionLayers(
			<DraftShell
				busy={false}
				text=""
				onChange={() => {}}
				onSend={() => {}}
				mode="paper"
				canSendOverride
				paperPanel={
					<PaperDraftCard
						state={state}
						activityPhase="Rendering page 3/12"
						onTabChange={() => {}}
						onSelectPaper={() => {}}
						onFileChange={() => {}}
						onArxivChange={() => {}}
						onGoalChange={() => {}}
						onStart={() => {}}
					/>
				}
			/>,
		);
		assert.match(html, /Study a research paper/);
		assert.match(html, /data-testid="paper-draft-card"/);
		assert.match(html, /Building · Rendering page 3\/12/);
		assert.match(html, /Image-only page 7 skipped/);
		assert.match(html, /aria-pressed="true"[^>]*data-testid="paper-goal-understand"/);
	});

	it("sends the expected POST bodies for existing papers, arXiv URLs, PDF uploads, and imported sources", async () => {
		const calls: { url: string; method: string; body: unknown }[] = [];
		const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const rawBody = init?.body instanceof FormData ? "[FormData]" : init?.body ? JSON.parse(String(init.body)) : null;
			calls.push({ url, method: init?.method ?? "GET", body: rawBody });
			if (url === "/api/papers") {
				return Response.json({ id: PAPER_ID, paper: FIXTURE_ENTRY, status: "building", reused: false }, { status: 202 });
			}
			if (url === "/api/chats") {
				return Response.json({ id: "chat_paper_1", title: "Teach" }, { status: 200 });
			}
			throw new Error(`Unexpected fetch ${url}`);
		}) as typeof fetch;

		const opening = buildPaperOpeningMessage(FIXTURE_ENTRY.title, "critique");
		assert.match(opening, /critique/);
		const href = await startDraftSession(opening, mockFetch, "paper", undefined, undefined, undefined, "crs_ml", undefined, {
			id: FIXTURE_ENTRY.id,
			title: FIXTURE_ENTRY.title,
		});
		assert.equal(href, "/chat/chat_paper_1");
		assert.deepEqual(calls[0], {
			url: "/api/chats",
			method: "POST",
			body: {
				title: opening,
				paper: { id: PAPER_ID, title: FIXTURE_ENTRY.title },
				courseId: "crs_ml",
			},
		});

		const noPaper = await startDraftSession(opening, mockFetch, "paper");
		assert.equal(noPaper, null);

		await resolvePaperForSession({
			state: { tab: "arxiv", papers: [], selectedPaperId: "", file: null, arxivInput: "https://arxiv.org/abs/1706.03762v7", goal: "" },
			fetchLike: mockFetch,
		});
		assert.deepEqual(calls[1], { url: "/api/papers", method: "POST", body: { arxivId: "1706.03762v7" } });

		await resolvePaperForSession({
			state: { tab: "source", papers: [], selectedPaperId: "", file: null, arxivInput: "", sourceId: "src_abc", goal: "" },
			courseId: "crs_ml",
			fetchLike: mockFetch,
		});
		assert.deepEqual(calls[2], { url: "/api/papers", method: "POST", body: { sourceId: "src_abc", courseId: "crs_ml" } });

		const pdfFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], "paper.pdf", { type: "application/pdf" });
		await resolvePaperForSession({
			state: { tab: "upload", papers: [], selectedPaperId: "", file: pdfFile, arxivInput: "", goal: "" },
			fetchLike: mockFetch,
		});
		assert.deepEqual(calls[3], { url: "/api/papers", method: "POST", body: "[FormData]" });
	});
});

describe("PaperPanel tabs, KaTeX equations, figure walkthrough, and page viewer", () => {
	const initialData: PaperPanelData = {
		paper: FIXTURE_ENTRY,
		dossier: FIXTURE_DOSSIER,
		index: FIXTURE_INDEX,
	};

	it("renders all four tabs from a parseDossier fixture and switches pages + sends figure walkthrough", async () => {
		const walkthroughs: string[] = [];
		const fixture = await mountPluginChrome(
			{ activate() {} },
			<PaperPanel
				paper={{ id: PAPER_ID, title: FIXTURE_ENTRY.title }}
				initialData={initialData}
				onClose={() => {}}
				onWalkThroughFigure={(msg) => walkthroughs.push(msg)}
			/>,
			{ pathname: "/chat/paper_1" },
		);

		try {
			const doc = fixture.document;
			assert.ok(doc.querySelector('[data-testid="paper-progress-line"]')?.textContent?.includes("Dossier ready"));
			assert.ok(doc.querySelector('[data-testid="paper-outline-tab"]')?.textContent?.includes("3 Model Architecture"));
			assert.equal(doc.querySelector('[data-testid="paper-page-indicator"]')?.textContent?.trim(), "1 / 4");

			// Jump page from outline + step prev/next
			await fixture.click(doc.querySelector<HTMLButtonElement>('[data-testid="paper-outline-page-2"]')!);
			assert.equal(doc.querySelector('[data-testid="paper-page-indicator"]')?.textContent?.trim(), "2 / 4");
			assert.match(doc.querySelector<HTMLImageElement>('[data-testid="paper-page-viewer"] img')!.getAttribute("src")!, /\/api\/papers\/0123456789abcdef\/pages\/2$/);

			await fixture.click(doc.querySelector<HTMLButtonElement>('[data-testid="paper-page-next"]')!);
			assert.equal(doc.querySelector('[data-testid="paper-page-indicator"]')?.textContent?.trim(), "3 / 4");
			await fixture.click(doc.querySelector<HTMLButtonElement>('[data-testid="paper-page-prev"]')!);
			assert.equal(doc.querySelector('[data-testid="paper-page-indicator"]')?.textContent?.trim(), "2 / 4");

			// Figures tab: thumbnail + click walkthrough
			await fixture.click(doc.querySelector<HTMLButtonElement>('[data-testid="paper-tab-figures"]')!);
			const figCard = doc.querySelector<HTMLElement>('[data-testid="paper-figure-card-F1"]');
			assert.ok(figCard);
			assert.match(figCard!.querySelector("img")!.getAttribute("src")!, /\/api\/papers\/0123456789abcdef\/pages\/2$/);
			await fixture.click(figCard!);
			assert.deepEqual(walkthroughs, ["Walk me through Figure 1"]);

			// Equations tab: KaTeX + symbol table
			await fixture.click(doc.querySelector<HTMLButtonElement>('[data-testid="paper-tab-equations"]')!);
			const eqMath = doc.querySelector('[data-testid="paper-equation-math-Q1"]');
			assert.ok(eqMath?.querySelector(".katex"), "Equations tab should render KaTeX markup");
			assert.ok(doc.querySelector('[data-testid="paper-equations-tab"]')?.textContent?.includes("Query matrix"));

			// Claims tab: evidence IDs, no coverage ticks when unavailable
			await fixture.click(doc.querySelector<HTMLButtonElement>('[data-testid="paper-tab-claims"]')!);
			const claimsText = doc.querySelector('[data-testid="paper-claims-tab"]')?.textContent ?? "";
			assert.match(claimsText, /E1/);
			assert.match(claimsText, /A1/);
			assert.equal(doc.querySelector('[data-testid="claim-covered-C1"]'), null);
		} finally {
			await fixture.close();
		}
	});

	it("renders coverage ticks on Claims when coverage data is supplied via coveredPaperItemIds", () => {
		assert.deepEqual([...coveredPaperItemIds(null)], []);
		const html = renderWithInteractionLayers(
			<PaperPanel
				paper={{ id: PAPER_ID, title: FIXTURE_ENTRY.title }}
				initialTab="claims"
				initialData={initialData}
				coverage={{ coveredIds: ["C1"] }}
				onClose={() => {}}
				onWalkThroughFigure={() => {}}
			/>,
		);
		assert.match(html, /data-testid="claim-covered-C1"/);
		assert.doesNotMatch(html, /data-testid="claim-covered-C2"/);
	});
});

describe("Chat header Paper chip, Sidebar badge, and PDF source row action", () => {
	function prepareChatDom(dom: Parameters<NonNullable<NonNullable<Parameters<typeof mountPluginChrome>[2]>["prepareDom"]>>[0]) {
		const prototype = dom.window.HTMLElement.prototype;
		const saved = [
			[dom.window, "location"],
			[dom.window, "localStorage"],
			[prototype, "getAnimations"],
			[prototype, "offsetWidth"],
		].map(([object, key]) => ({
			object: object as object,
			key: key as string,
			descriptor: Object.getOwnPropertyDescriptor(object, key as string),
		}));
		const values = new Map<string, string>();
		Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
		Object.defineProperty(dom.window, "localStorage", {
			configurable: true,
			value: {
				getItem: (key: string) => values.get(key) ?? null,
				setItem: (key: string, value: string) => values.set(key, value),
				removeItem: (key: string) => values.delete(key),
			},
		});
		Object.defineProperty(prototype, "getAnimations", { configurable: true, value: () => [] });
		Object.defineProperty(prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
		return () => {
			for (const { object, key, descriptor } of saved) {
				if (descriptor) Object.defineProperty(object, key, descriptor);
				else Reflect.deleteProperty(object, key);
			}
		};
	}

	it("shows the Paper chip ONLY when record.paper is set and sends figure walkthroughs through /api/chat", async () => {
		const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
		Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
		const chatPosts: unknown[] = [];

		const fixtureFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/models") {
				const model = { id: "fixture-model", name: "Fixture", provider: "fixture", input: ["text"], reasoning: false, supportedLevels: ["off"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
				return Response.json({ models: [model], providers: [{ id: "fixture", label: "Fixture", keyPresent: true }], defaults: null, slots: { strong: { model: { provider: "fixture", id: "fixture-model" }, thinkingLevel: "off" } }, rolePins: {} });
			}
			if (url === "/api/settings") return Response.json({});
			if (url === "/api/chats/one") return Response.json({ id: "one", messages: [], paper: { id: PAPER_ID, title: FIXTURE_ENTRY.title } });
			if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
			if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
			if (url === `/api/papers/${PAPER_ID}`) return Response.json({ paper: FIXTURE_ENTRY, dossier: FIXTURE_DOSSIER, status: "ready", index: FIXTURE_INDEX });
			if (url === "/api/activity") return Response.json({ papers: [], jobs: [], pluginWorkers: [], extractions: [], graphRevision: 0 });
			if (url === "/api/chat") {
				chatPosts.push(JSON.parse(String(init?.body)));
				return Response.json({ ok: true });
			}
			throw new Error(`Unexpected request: ${url}`);
		}) as typeof fetch;

		const noPaper = await mountPluginChrome(
			{ activate() {} },
			<Chat chatId="one" title="Normal session" initialMessages={[]} />,
			{ pathname: "/chat/one", prepareDom: prepareChatDom, fetch: fixtureFetch },
		);
		try {
			assert.equal(noPaper.document.querySelector('[data-testid="paper-chip"]'), null);
		} finally {
			await noPaper.close();
		}

		const withPaper = await mountPluginChrome(
			{ activate() {} },
			<Chat
				chatId="one"
				title="Paper session"
				initialMessages={[]}
				initialConfigured
				initialPaper={{ id: PAPER_ID, title: FIXTURE_ENTRY.title }}
			/>,
			{ pathname: "/chat/one", prepareDom: prepareChatDom, fetch: fixtureFetch },
		);
		try {
			const doc = withPaper.document;
			const chip = doc.querySelector<HTMLButtonElement>('[data-testid="paper-chip"]');
			assert.ok(chip, "paper-chip should render when record.paper is set");
			await withPaper.click(chip!);
			assert.ok(doc.querySelector('[data-testid="paper-panel"]'));
			await withPaper.click(doc.querySelector<HTMLButtonElement>('[data-testid="paper-tab-figures"]')!);
			await withPaper.click(doc.querySelector<HTMLElement>('[data-testid="paper-figure-card-F1"]')!);
			assert.equal(doc.querySelector('[data-testid="paper-panel"]'), null, "clicking a figure closes the panel");
			assert.equal(chatPosts.length, 1);
			assert.equal((chatPosts[0] as { input?: { text?: string } }).input?.text, "Walk me through Figure 1");
		} finally {
			await withPaper.close();
			if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
			else Reflect.deleteProperty(globalThis, "ResizeObserver");
		}
	});

	it("renders a Paper badge in Sidebar SessionRow when paper is set, and Study this paper on PDF source rows", () => {
		const baseItem: ChatListItem = {
			id: "c1",
			title: "Transformer paper",
			createdAt: "2026-12-07T10:00:00.000Z",
			updatedAt: "2026-12-07T10:00:00.000Z",
			kind: "teach",
			messageCount: 1,
			phase: "probe",
			pendingQuestion: false,
			pendingProblem: false,
			busy: false,
			compacting: false,
		};
		const withBadge = renderToStaticMarkup(<SessionRow chat={{ ...baseItem, paper: { id: PAPER_ID, title: FIXTURE_ENTRY.title } }} active={false} onOpen={() => {}} />);
		const withoutBadge = renderToStaticMarkup(<SessionRow chat={baseItem} active={false} onOpen={() => {}} />);
		assert.match(withBadge, /data-testid="session-paper-badge"[^>]*>Paper</);
		assert.doesNotMatch(withoutBadge, /data-testid="session-paper-badge"/);

		const tableHtml = renderToStaticMarkup(
			<ChainTableBody
				nodes={[]}
				chains={[]}
				sessions={{}}
				fileSources={{ src_pdf: "/tmp/attention.pdf", src_md: "/tmp/notes.md" }}
				directory={{
					organization: { version: 1, folders: [], placements: {} },
					sources: [
						{ id: "src_pdf", kind: "notes", label: "attention.pdf", createdAt: "2026-12-07T00:00:00.000Z", filePath: "/tmp/attention.pdf" },
						{ id: "src_md", kind: "notes", label: "notes.md", createdAt: "2026-12-07T00:00:00.000Z", filePath: "/tmp/notes.md" },
					],
				}}
				query=""
				onQuery={() => {}}
				sort={{ col: "name", dir: 1 }}
				onSort={() => {}}
				expandedClusters={new Set()}
				onToggleCluster={() => {}}
				expandedChains={new Set()}
				onToggleChain={() => {}}
				selection={new Set()}
				selectedSources={new Set()}
				selectedFolders={new Set()}
				onToggleNodes={() => {}}
				onToggleSource={() => {}}
				onToggleFolder={() => {}}
				onClear={() => {}}
				onDelete={() => {}}
				onClose={() => {}}
			/>,
		);
		assert.match(tableHtml, /data-testid="source-row-menu-src_pdf"/);
		assert.doesNotMatch(tableHtml, /data-testid="source-row-menu-src_md"/);
		assert.equal(studyPaperHref("src_pdf", "attention.pdf"), "/chat/new?mode=paper&sourceId=src_pdf&sourceLabel=attention.pdf");
	});

	it("refreshes Chat paperDossier on papers-changed and preserves initialPaperDossier when a snapshot omits it", async () => {
		const { ServerEventsProvider } = await import("../components/server-events.tsx");
		const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
		Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
		const listeners = new Map<string, Array<(data: string) => void>>();
		const connect = () => ({
			close() {},
			onOpen() {},
			onEvent(name: string, cb: (data: string) => void) {
				const list = listeners.get(name) ?? [];
				list.push(cb);
				listeners.set(name, list);
			},
		});
		let serverDossier: Dossier | null | undefined = parseDossier({ ...FIXTURE_DOSSIER_RAW, claims: [], components: [], experiments: [], limitations: [], status: "building" });
		const fixtureFetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/models") {
				const model = { id: "fixture-model", name: "Fixture", provider: "fixture", input: ["text"], reasoning: false, supportedLevels: ["off"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
				return Response.json({ models: [model], providers: [{ id: "fixture", label: "Fixture", keyPresent: true }], defaults: null, slots: { strong: { model: { provider: "fixture", id: "fixture-model" }, thinkingLevel: "off" } }, rolePins: {} });
			}
			if (url === "/api/settings") return Response.json({});
			if (url === "/api/chats/one") return Response.json({ id: "one", messages: [], paper: { id: PAPER_ID, title: FIXTURE_ENTRY.title }, ...(serverDossier !== undefined ? { paperDossier: serverDossier } : {}) });
			if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
			if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
			if (url === "/api/activity") return Response.json({ papers: [], jobs: [], pluginWorkers: [], extractions: [], graphRevision: 0 });
			throw new Error(`Unexpected request: ${url}`);
		}) as typeof fetch;

		const mounted = await mountPluginChrome(
			{ activate() {} },
			<ServerEventsProvider connect={connect}>
				<Chat
					chatId="one"
					title="Paper session"
					initialMessages={[]}
					initialConfigured
					initialPaper={{ id: PAPER_ID, title: FIXTURE_ENTRY.title }}
					initialPaperDossier={serverDossier}
				/>
			</ServerEventsProvider>,
			{ pathname: "/chat/one", prepareDom: prepareChatDom, fetch: fixtureFetch },
		);
		try {
			const doc = mounted.document;
			assert.match(doc.querySelector('[data-testid="session-progress"]')?.textContent ?? "", /0 \/ 0 paper items touched/);

			// Dossier finishes building and emits papers-changed; Chat should sync without a user turn.
			serverDossier = FIXTURE_DOSSIER;
			for (const cb of listeners.get("papers-changed") ?? []) {
				await React.act(async () => { cb(JSON.stringify({ paperId: PAPER_ID })); });
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.match(doc.querySelector('[data-testid="session-progress"]')?.textContent ?? "", /0 \/ 4 paper items touched/);

			// A partial snapshot omitting paperDossier must not clobber existing paperDossier state.
			serverDossier = undefined;
			for (const cb of listeners.get("record-changed") ?? []) {
				await React.act(async () => { cb(JSON.stringify({ chatId: "one" })); });
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.match(doc.querySelector('[data-testid="session-progress"]')?.textContent ?? "", /0 \/ 4 paper items touched/);
		} finally {
			await mounted.close();
			if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
			else Reflect.deleteProperty(globalThis, "ResizeObserver");
		}
	});

	it("PaperPanel clears pageError when papers-changed refreshes the paper", async () => {
		const { ServerEventsProvider } = await import("../components/server-events.tsx");
		const listeners = new Map<string, Array<(data: string) => void>>();
		const connect = () => ({
			close() {},
			onOpen() {},
			onEvent(name: string, cb: (data: string) => void) {
				const list = listeners.get(name) ?? [];
				list.push(cb);
				listeners.set(name, list);
			},
		});
		const buildingEntry: PaperEntry = { ...FIXTURE_ENTRY, status: "building" };
		let currentEntry = buildingEntry;
		const fixtureFetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === `/api/papers/${PAPER_ID}`) return Response.json({ paper: currentEntry, dossier: { ...FIXTURE_DOSSIER, status: currentEntry.status }, status: currentEntry.status, index: FIXTURE_INDEX });
			if (url === "/api/activity") return Response.json({ papers: [], jobs: [], pluginWorkers: [], extractions: [], graphRevision: 0 });
			throw new Error(`Unexpected request: ${url}`);
		}) as typeof fetch;

		const mounted = await mountPluginChrome(
			{ activate() {} },
			<ServerEventsProvider connect={connect}>
				<PaperPanel
					paper={{ id: PAPER_ID, title: FIXTURE_ENTRY.title }}
					onClose={() => {}}
					onWalkThroughFigure={() => {}}
				/>
			</ServerEventsProvider>,
			{ pathname: "/chat/paper_1", fetch: fixtureFetch },
		);
		try {
			await new Promise((r) => setTimeout(r, 20));
			const doc = mounted.document;
			const img = doc.querySelector<HTMLImageElement>('[data-testid="paper-page-viewer"] img');
			assert.ok(img);
			await React.act(async () => { img!.dispatchEvent(new doc.defaultView!.Event("error")); });
			assert.match(doc.querySelector('[data-testid="paper-page-viewer"]')?.textContent ?? "", /Page 1 image not available yet/);

			currentEntry = FIXTURE_ENTRY;
			for (const cb of listeners.get("papers-changed") ?? []) {
				await React.act(async () => { cb(JSON.stringify({ paperId: PAPER_ID })); });
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.ok(doc.querySelector('[data-testid="paper-page-viewer"] img'), "page 1 img should re-mount after papers-changed");
		} finally {
			await mounted.close();
		}
	});

	it("NewSession switches to paper mode and source tab when Study-this-paper query props update", async () => {
		const savedObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
		Object.assign(globalThis, { ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } });
		const { NewSession } = await import("../components/new-session.tsx");
		const fixtureFetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/models") return Response.json({ models: [], providers: [], defaults: null, slots: {}, rolePins: {} });
			if (url === "/api/courses") return Response.json({ courses: [], membership: {} });
			if (url === "/api/papers") return Response.json({ papers: [] });
			if (url === "/api/activity") return Response.json({ papers: [], jobs: [], pluginWorkers: [], extractions: [], graphRevision: 0 });
			throw new Error(`Unexpected request: ${url}`);
		}) as typeof fetch;

		const mounted = await mountPluginChrome(
			{ activate() {} },
			<NewSession initialConfigured mode="teach" />,
			{ pathname: "/chat/new", prepareDom: prepareChatDom, fetch: fixtureFetch },
		);
		try {
			assert.equal(mounted.document.querySelector('[data-testid="paper-draft-card"]'), null);
			await mounted.render(<NewSession initialConfigured mode="paper" initialPaperSourceId="src_abc" initialPaperSourceLabel="paper.pdf" />);
			assert.ok(mounted.document.querySelector('[data-testid="paper-draft-card"]'), "NewSession should switch to paper mode");
			assert.ok(mounted.document.querySelector('[data-testid="paper-prefilled-source"]'), "NewSession should select prefilled source tab");
		} finally {
			await mounted.close();
			if (savedObserver) Object.defineProperty(globalThis, "ResizeObserver", savedObserver);
			else Reflect.deleteProperty(globalThis, "ResizeObserver");
		}
	});
});
