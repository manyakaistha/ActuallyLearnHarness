import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { AntigravityInstallationStatus } from "../components/settings/antigravity-status.tsx";
import { onSettingsSaved } from "../components/settings-signal.ts";
import { formatLocalTime } from "../components/antigravity-shared.ts";
import {
	ANTIGRAVITY_REQUEST_HEADER,
	type AntigravityAccountStatus,
	type AntigravityActionRequest,
	type AntigravityStatus,
} from "../src/core/contracts/antigravity.ts";

const dom = parseHTML("<html><body></body></html>");
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	Event: dom.window.Event,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");

const originalFetch = globalThis.fetch;
const originalWindowOpen = dom.window.open;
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
		models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingLevels: ["low", "high"] }],
		modelsUpdatedAt: 1000,
		...over,
	};
}

function makeStatus(over: Partial<AntigravityStatus> = {}): AntigravityStatus {
	const accounts = over.accounts ?? [makeAccount()];
	return {
		enabled: true,
		platformSupported: true,
		runtime: {
			state: "installed",
			version: "1.5.12",
			latestVersion: "1.5.12",
			updateAvailable: false,
		},
		accounts,
		activeAccountId: accounts.find((a) => a.active)?.id ?? null,
		models: accounts.find((a) => a.active)?.models ?? [],
		modelsUpdatedAt: 1000,
		...over,
	};
}

async function mount(node: React.ReactNode = <AntigravityInstallationStatus />) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(node);
	});
}

function byTest<T extends HTMLElement = HTMLElement>(id: string): T {
	const el = document.querySelector<T>(`[data-testid="${id}"]`);
	assert.ok(el, `missing data-testid="${id}"`);
	return el;
}

function setInputValue(input: HTMLInputElement, value: string) {
	const descriptor = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value");
	descriptor?.set?.call(input, value);
	input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	root = undefined;
	host = undefined;
	globalThis.fetch = originalFetch;
	dom.window.open = originalWindowOpen;
});

test("initial SSR render is collapsed and off", () => {
	const html = renderToStaticMarkup(<AntigravityInstallationStatus />);
	assert.match(html, /Antigravity/);
	assert.match(html, /aria-checked="false"/);
	assert.ok(!html.includes("antigravity-accounts-section"));
});

test("garbage fetch response does not crash and shows an alert", async () => {
	globalThis.fetch = (async () => Response.json({ garbage: true, account: { state: "old" } })) as typeof fetch;
	await mount();
	assert.match(byTest("antigravity-error").textContent ?? "", /Could not load Antigravity status/);
	const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
	assert.equal(toggle.disabled, true);
});

test("renders accounts in order with state badges, paused local time, and muted footer note", async () => {
	const futurePause = Date.now() + 30 * 60_000;
	const pastPause = Date.now() - 5 * 60_000;
	const status = makeStatus({
		accounts: [
			makeAccount({ id: "a1", name: "Paid", email: "paid@example.com", tier: "Google AI Pro", active: true, state: "signed-in" }),
			makeAccount({ id: "a2", name: "Student", email: "student@example.edu", tier: null, active: false, state: "signed-in", pausedUntil: futurePause }),
			makeAccount({ id: "a3", name: "Backup", email: null, tier: null, active: false, state: "signed-out", models: [], pausedUntil: pastPause }),
			makeAccount({ id: "a4", name: "Pending", email: null, tier: null, active: false, state: "signing-in", signIn: { awaitingCode: true, expiresAt: futurePause }, models: [] }),
			makeAccount({ id: "a5", name: "Broken", email: null, tier: null, active: false, state: "error", error: "Profile locked", models: [] }),
		],
	});
	globalThis.fetch = (async (url, init) => {
		assert.equal(new Headers(init?.headers).get(ANTIGRAVITY_REQUEST_HEADER), "1");
		if (String(url).startsWith("/api/antigravity")) return Response.json(status);
		throw new Error(`unexpected ${url}`);
	}) as typeof fetch;

	await mount();

	const rows = [...document.querySelectorAll('[data-testid^="antigravity-account-a"]')].filter((el) =>
		/^antigravity-account-a\d$/.test(el.getAttribute("data-testid") ?? ""),
	);
	assert.deepEqual(rows.map((r) => r.getAttribute("data-testid")), [
		"antigravity-account-a1",
		"antigravity-account-a2",
		"antigravity-account-a3",
		"antigravity-account-a4",
		"antigravity-account-a5",
	]);

	assert.equal(byTest("antigravity-account-active-a1").textContent, "Active");
	assert.equal(byTest("antigravity-account-tier-a1").textContent, "Google AI Pro");
	assert.equal(byTest("antigravity-account-paused-a2").textContent, `Paused until ${formatLocalTime(futurePause)}`);
	assert.equal(byTest("antigravity-account-email-a3").textContent, "Not signed in");
	assert.equal(byTest("antigravity-account-state-a3").textContent, "Signed out");
	assert.ok(!byTest("antigravity-account-a3").textContent?.includes("Paused until"), "expired pause is hidden");
	assert.equal(byTest("antigravity-account-state-a4").textContent, "Signing in…");
	assert.equal(byTest("antigravity-account-state-a5").textContent, "Profile locked");
	assert.match(
		byTest("antigravity-accounts-note").textContent ?? "",
		/Each account keeps its own Google sign-in\. When the active account runs out of quota, LearnHarness switches to the next one and tells you in the chat\./,
	);
});

test("disables only the row with an in-progress operation; other rows remain usable", async () => {
	const status = makeStatus({
		accounts: [
			makeAccount({ id: "busy", name: "Busy", active: true, operation: "refresh" }),
			makeAccount({ id: "free", name: "Free", active: false, state: "signed-in" }),
		],
	});
	globalThis.fetch = (async () => Response.json(status)) as typeof fetch;
	await mount();

	assert.equal(byTest<HTMLButtonElement>("antigravity-refresh-busy").disabled, true);
	assert.equal(byTest<HTMLButtonElement>("antigravity-rename-busy").disabled, true);
	assert.equal(byTest<HTMLButtonElement>("antigravity-remove-account-busy").disabled, true);
	assert.equal(byTest<HTMLButtonElement>("antigravity-activate-free").disabled, false);
	assert.equal(byTest<HTMLButtonElement>("antigravity-refresh-free").disabled, false);
});

test("add, rename, activate, refresh, sign-out confirm, and remove confirm flows post expected bodies and notify signal", async () => {
	const posts: AntigravityActionRequest[] = [];
	const signals: string[] = [];
	const off = onSettingsSaved((s) => signals.push(s));

	let current = makeStatus({
		accounts: [
			makeAccount({ id: "a1", name: "Paid", active: true, state: "signed-in" }),
			makeAccount({ id: "a2", name: "Backup", active: false, state: "signed-in" }),
		],
	});

	globalThis.fetch = (async (url, init) => {
		assert.equal(new Headers(init?.headers).get(ANTIGRAVITY_REQUEST_HEADER), "1");
		if (init?.method === "POST") {
			const body = JSON.parse(String(init.body)) as AntigravityActionRequest;
			posts.push(body);
			if (body.action === "add-account") {
				current = makeStatus({
					accounts: [...current.accounts, makeAccount({ id: "a3", name: body.name!, active: false, state: "signed-out", email: null, tier: null, models: [] })],
				});
			} else if (body.action === "rename-account") {
				current = makeStatus({
					accounts: current.accounts.map((a) => (a.id === body.accountId ? { ...a, name: body.name! } : a)),
				});
			} else if (body.action === "activate") {
				current = makeStatus({
					accounts: current.accounts.map((a) => ({ ...a, active: a.id === body.accountId })),
				});
			} else if (body.action === "refresh") {
				current = makeStatus({ ...current, modelsUpdatedAt: 2000 });
			} else if (body.action === "sign-out") {
				current = makeStatus({
					accounts: current.accounts.map((a) => (a.id === body.accountId ? { ...a, state: "signed-out", email: null } : a)),
				});
			} else if (body.action === "remove-account") {
				current = makeStatus({
					accounts: current.accounts.filter((a) => a.id !== body.accountId),
				});
			}
			return Response.json(current);
		}
		assert.ok(String(url).startsWith("/api/antigravity"));
		return Response.json(current);
	}) as typeof fetch;

	try {
		await mount();

		// Add account
		await act(async () => byTest("antigravity-add-account").click());
		const addInput = byTest<HTMLInputElement>("antigravity-add-account-input");
		assert.match(addInput.placeholder, /Paid/);
		await act(async () => setInputValue(addInput, "  Student  "));
		await act(async () => byTest("antigravity-add-account-submit").click());
		assert.deepEqual(posts.at(-1), { action: "add-account", name: "Student" });
		assert.equal(byTest("antigravity-account-name-a3").textContent, "Student");

		// Rename
		await act(async () => byTest("antigravity-rename-a2").click());
		const renameInput = byTest<HTMLInputElement>("antigravity-rename-input-a2");
		await act(async () => setInputValue(renameInput, "Work"));
		await act(async () => byTest("antigravity-rename-save-a2").click());
		assert.deepEqual(posts.at(-1), { action: "rename-account", accountId: "a2", name: "Work" });
		assert.equal(byTest("antigravity-account-name-a2").textContent, "Work");

		// Activate
		await act(async () => byTest("antigravity-activate-a2").click());
		assert.deepEqual(posts.at(-1), { action: "activate", accountId: "a2" });
		assert.ok(signals.includes("antigravity"));

		// Refresh
		const sigBefore = signals.length;
		await act(async () => byTest("antigravity-refresh-a2").click());
		assert.deepEqual(posts.at(-1), { action: "refresh", accountId: "a2" });
		assert.ok(signals.length > sigBefore);

		// Sign out confirm step
		const postsBeforeSignOut = posts.length;
		await act(async () => byTest("antigravity-signout-a2").click());
		assert.equal(posts.length, postsBeforeSignOut, "sign-out must wait for confirm");
		assert.ok(byTest("antigravity-signout-confirm-a2"));
		await act(async () => byTest("antigravity-signout-confirm-btn-a2").click());
		assert.deepEqual(posts.at(-1), { action: "sign-out", accountId: "a2" });

		// Remove confirm step
		const postsBeforeRemove = posts.length;
		await act(async () => byTest("antigravity-remove-account-a3").click());
		assert.equal(posts.length, postsBeforeRemove, "remove must wait for confirm");
		assert.match(
			byTest("antigravity-remove-confirm-a3").textContent ?? "",
			/Removes this account and its private Antigravity folder from LearnHarness\./,
		);
		await act(async () => byTest("antigravity-remove-confirm-btn-a3").click());
		assert.deepEqual(posts.at(-1), { action: "remove-account", accountId: "a3" });
		assert.equal(document.querySelector('[data-testid="antigravity-account-a3"]'), null);
	} finally {
		off();
	}
});

test("sign-in panel opens google URL safely, hides non-google URLs, submits code, clears input, and cancels", async () => {
	const posts: AntigravityActionRequest[] = [];
	const opened: unknown[][] = [];
	dom.window.open = ((...args: unknown[]) => {
		opened.push(args);
		return null;
	}) as typeof dom.window.open;

	const expiresAt = Date.now() + 5 * 60_000;
	let current = makeStatus({
		accounts: [
			makeAccount({
				id: "a1",
				name: "Paid",
				active: true,
				state: "signing-in",
				operation: "sign-in",
				signIn: {
					authorizationUrl: "https://accounts.google.com/o/oauth2/auth?client_id=123",
					awaitingCode: true,
					hint: "Check your browser tab",
					expiresAt,
				},
			}),
			makeAccount({
				id: "a2",
				name: "Spoofed",
				active: false,
				state: "signing-in",
				operation: "sign-in",
				signIn: {
					authorizationUrl: "https://evil.example.com/phish",
					awaitingCode: true,
					expiresAt,
				},
			}),
		],
	});

	globalThis.fetch = (async (_url, init) => {
		if (init?.method === "POST") {
			const body = JSON.parse(String(init.body)) as AntigravityActionRequest;
			posts.push(body);
			if (body.action === "cancel-sign-in") {
				current = makeStatus({
					accounts: current.accounts.map((a) =>
						a.id === body.accountId ? { ...a, state: "signed-out", operation: undefined, signIn: undefined } : a,
					),
				});
			}
		}
		return Response.json(current);
	}) as typeof fetch;

	await mount();

	// Safe Google button rendered and calls window.open with noopener,noreferrer
	const googleBtn = byTest("antigravity-open-google-signin-a1");
	await act(async () => googleBtn.click());
	assert.deepEqual(opened, [["https://accounts.google.com/o/oauth2/auth?client_id=123", "_blank", "noopener,noreferrer"]]);

	// Non-Google link must NOT render
	assert.equal(document.querySelector('[data-testid="antigravity-open-google-signin-a2"]'), null);

	// Instructions, hint, expiry
	const panel = byTest("antigravity-signin-panel-a1");
	assert.match(panel.textContent ?? "", /Sign in with the Google account for Paid, then copy the code the Antigravity page shows and paste it here\./);
	assert.equal(byTest("antigravity-signin-hint-a1").textContent, "Check your browser tab");
	assert.equal(byTest("antigravity-signin-expires-a1").textContent, `Expires at ${formatLocalTime(expiresAt)}`);

	// Code input attributes + submit clears input
	const codeInput = byTest<HTMLInputElement>("antigravity-signin-code-a1");
	assert.equal(codeInput.getAttribute("autoComplete") ?? codeInput.getAttribute("autocomplete") ?? codeInput.autocomplete, "off");
	assert.equal(codeInput.spellcheck, false);
	await act(async () => setInputValue(codeInput, "secret-oauth-code"));
	await act(async () => byTest("antigravity-signin-submit-a1").click());
	assert.deepEqual(posts.at(-1), { action: "submit-code", accountId: "a1", code: "secret-oauth-code" });
	assert.equal(codeInput.value, "", "code input must clear after submit");

	// Cancel sign-in
	await act(async () => byTest("antigravity-signin-cancel-a1").click());
	assert.deepEqual(posts.at(-1), { action: "cancel-sign-in", accountId: "a1" });
});

test("checks updates on mount and focus, while plain polls omit checkUpdates=1", async () => {
	const urls: string[] = [];
	let current = makeStatus();
	globalThis.fetch = (async (url) => {
		urls.push(String(url));
		return Response.json(current);
	}) as typeof fetch;

	await mount();
	assert.deepEqual(urls, ["/api/antigravity", "/api/antigravity?checkUpdates=1"]);

	await act(async () => {
		dom.window.dispatchEvent(new dom.window.Event("focus"));
	});
	assert.deepEqual(urls, [
		"/api/antigravity",
		"/api/antigravity?checkUpdates=1",
		"/api/antigravity",
		"/api/antigravity?checkUpdates=1",
	]);

	// Now simulate an active operation triggering polling; polls must not pass checkUpdates=1.
	await act(async () => root?.unmount());
	urls.length = 0;
	current = makeStatus({
		runtime: { state: "installing", version: null, latestVersion: "1.5.12", progress: "50%" },
	});
	const origSetTimeout = globalThis.setTimeout;
	let pollCb: (() => void) | undefined;
	globalThis.setTimeout = ((fn: () => void, ms?: number) => {
		if (ms === 1_500) {
			pollCb = fn;
			return 1 as unknown as ReturnType<typeof setTimeout>;
		}
		return origSetTimeout(fn, ms);
	}) as typeof setTimeout;
	try {
		await mount();
		assert.deepEqual(urls, ["/api/antigravity"]);
		assert.ok(pollCb, "polling timer should be scheduled");
		await act(async () => {
			pollCb!();
		});
		assert.deepEqual(urls, ["/api/antigravity", "/api/antigravity"]);
	} finally {
		globalThis.setTimeout = origSetTimeout;
	}
});
