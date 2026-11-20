import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AntigravityAccountSwitcher } from "../components/antigravity-account-switcher.tsx";
import { ModelControl } from "../components/model-picker.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { notifySettingsSaved, onSettingsSaved } from "../components/settings-signal.ts";
import { formatLocalTime } from "../components/antigravity-shared.ts";
import {
	ANTIGRAVITY_REQUEST_HEADER,
	type AntigravityAccountStatus,
	type AntigravityActionRequest,
	type AntigravityStatus,
} from "../src/core/contracts/antigravity.ts";

const dom = parseHTML("<html><body></body></html>");
dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({
	top: 500,
	bottom: 524,
	left: 100,
	right: 200,
	width: 100,
	height: 24,
	x: 100,
	y: 500,
	toJSON: () => ({}),
});
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	Event: dom.window.Event,
	CustomEvent: dom.window.CustomEvent,
	PointerEvent: dom.window.Event,
	requestAnimationFrame: (cb: () => void) => {
		cb();
		return 1;
	},
	cancelAnimationFrame: () => {},
	IS_REACT_ACT_ENVIRONMENT: true,
});

const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

function makeAccount(over: Partial<AntigravityAccountStatus> = {}): AntigravityAccountStatus {
	return {
		id: "acc-1",
		name: "Paid",
		email: "paid@example.com",
		tier: "Google AI Pro",
		active: true,
		state: "signed-in",
		models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingLevels: [] }],
		modelsUpdatedAt: 1000,
		...over,
	};
}

function makeStatus(over: Partial<AntigravityStatus> = {}): AntigravityStatus {
	const accounts = over.accounts ?? [
		makeAccount({ id: "acc-1", name: "Paid", email: "paid@example.com", active: true }),
		makeAccount({ id: "acc-2", name: "Student", email: "student@example.edu", active: false }),
	];
	return {
		enabled: true,
		platformSupported: true,
		runtime: { state: "installed", version: "1.5.12", latestVersion: "1.5.12" },
		accounts,
		activeAccountId: accounts.find((a) => a.active)?.id ?? null,
		models: accounts.find((a) => a.active)?.models ?? [],
		modelsUpdatedAt: 1000,
		...over,
	};
}

async function mount(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<InteractionLayersProvider>{node}</InteractionLayersProvider>);
	});
}

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	root = undefined;
	host = undefined;
	globalThis.fetch = originalFetch;
});

test("hidden and skips fetching for non-antigravity models", async () => {
	const calls: string[] = [];
	globalThis.fetch = (async (url) => {
		calls.push(String(url));
		return Response.json(makeStatus());
	}) as typeof fetch;

	await mount(<AntigravityAccountSwitcher selectedModel="openrouter:gpt-4o" />);
	assert.equal(document.querySelector('[data-testid="antigravity-account-pill"]'), null);
	assert.deepEqual(calls, []);
});

test("hidden when fewer than 2 accounts, disabled, or API fails/returns garbage", async () => {
	globalThis.fetch = (async () => Response.json(makeStatus({ accounts: [makeAccount()] }))) as typeof fetch;
	await mount(<AntigravityAccountSwitcher selectedModel="antigravity:gemini-4-neon" />);
	assert.equal(document.querySelector('[data-testid="antigravity-account-pill"]'), null);

	await act(async () => root?.unmount());
	globalThis.fetch = (async () => Response.json(makeStatus({ enabled: false }))) as typeof fetch;
	await mount(<AntigravityAccountSwitcher selectedModel="antigravity:gemini-4-neon" />);
	assert.equal(document.querySelector('[data-testid="antigravity-account-pill"]'), null);

	await act(async () => root?.unmount());
	globalThis.fetch = (async () => new Response("bad", { status: 500 })) as typeof fetch;
	await mount(<AntigravityAccountSwitcher selectedModel="antigravity:gemini-4-neon" />);
	assert.equal(document.querySelector('[data-testid="antigravity-account-pill"]'), null);

	await act(async () => root?.unmount());
	globalThis.fetch = (async () => Response.json({ garbage: true })) as typeof fetch;
	await mount(<AntigravityAccountSwitcher selectedModel="antigravity:gemini-4-neon" />);
	assert.equal(document.querySelector('[data-testid="antigravity-account-pill"]'), null);
});

test("renders pill when antigravity model + >=2 accounts, lists unusable states disabled, activates and notifies signal", async () => {
	const pausedUntil = Date.now() + 20 * 60_000;
	const posts: AntigravityActionRequest[] = [];
	const signals: string[] = [];
	const off = onSettingsSaved((s) => signals.push(s));

	let current = makeStatus({
		accounts: [
			makeAccount({ id: "a1", name: "Paid", email: "paid@example.com", active: true, state: "signed-in" }),
			makeAccount({ id: "a2", name: "Student", email: "student@example.edu", active: false, state: "signed-in" }),
			makeAccount({ id: "a3", name: "Paused", email: "paused@example.com", active: false, state: "signed-in", pausedUntil }),
			makeAccount({ id: "a4", name: "Out", email: null, active: false, state: "signed-out" }),
		],
	});

	let gets = 0;
	globalThis.fetch = (async (url, init) => {
		assert.equal(url, "/api/antigravity");
		assert.equal(new Headers(init?.headers).get(ANTIGRAVITY_REQUEST_HEADER), "1");
		if (init?.method === "POST") {
			const body = JSON.parse(String(init.body)) as AntigravityActionRequest;
			posts.push(body);
			current = makeStatus({
				accounts: current.accounts.map((a) => ({ ...a, active: a.id === body.accountId })),
			});
			return Response.json(current);
		}
		gets++;
		return Response.json(current);
	}) as typeof fetch;

	try {
		await mount(<AntigravityAccountSwitcher selectedModel="antigravity:gemini-4-neon" />);

		const pill = document.querySelector<HTMLButtonElement>('[data-testid="antigravity-account-pill"]')!;
		assert.ok(pill);
		assert.equal(pill.querySelector("span")?.textContent, "Paid");
		assert.equal(gets, 1);

		// Settings signal triggers refresh
		await act(async () => notifySettingsSaved("antigravity"));
		assert.equal(gets, 2);

		// Opening fetches fresh status and lists accounts
		await act(async () => pill.click());
		assert.equal(gets, 3);
		const menu = document.querySelector('[data-testid="antigravity-account-menu"]')!;
		assert.ok(menu);

		const pausedBtn = document.querySelector<HTMLButtonElement>('[data-testid="antigravity-account-option-a3"]')!;
		assert.equal(pausedBtn.disabled, true);
		assert.match(pausedBtn.textContent ?? "", new RegExp(`paused until ${formatLocalTime(pausedUntil)}`));

		const outBtn = document.querySelector<HTMLButtonElement>('[data-testid="antigravity-account-option-a4"]')!;
		assert.equal(outBtn.disabled, true);
		assert.match(outBtn.textContent ?? "", /signed out/);

		const studentBtn = document.querySelector<HTMLButtonElement>('[data-testid="antigravity-account-option-a2"]')!;
		assert.equal(studentBtn.disabled, false);
		await act(async () => studentBtn.click());

		assert.deepEqual(posts, [{ action: "activate", accountId: "a2" }]);
		assert.ok(signals.includes("antigravity"));
		assert.equal(document.querySelector('[data-testid="antigravity-account-menu"]'), null);
		assert.equal(document.querySelector('[data-testid="antigravity-account-pill"] span')?.textContent, "Student");
	} finally {
		off();
	}
});

test("ModelControl renders the account switcher pill next to the model picker when antigravity model is active", async () => {
	globalThis.fetch = (async (url) => {
		if (url === "/api/models") {
			return Response.json({
				models: [{ provider: "antigravity", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: false, input: ["text"], supportedLevels: [], cost: null, contextWindow: 100000, maxTokens: 8192 }],
				providers: [],
				slots: { strong: { model: { provider: "antigravity", id: "gemini-4-neon" } }, cheap: null, vision: null },
				defaults: null,
				rolePins: { researcher: null, demoBuilder: null, visualMaker: null, extractor: null, auditor: null, sideQuestion: null },
			});
		}
		if (url === "/api/settings") {
			return Response.json({ settings: { models: { strong: { model: { provider: "antigravity", id: "gemini-4-neon" } } } } });
		}
		if (url === "/api/antigravity") {
			return Response.json(makeStatus());
		}
		throw new Error(`unexpected ${url}`);
	}) as typeof fetch;

	await mount(<ModelControl />);
	assert.ok(document.querySelector('[data-testid="stats-model"]'));
	assert.equal(document.querySelector('[data-testid="antigravity-account-pill"] span')?.textContent, "Paid");
});
