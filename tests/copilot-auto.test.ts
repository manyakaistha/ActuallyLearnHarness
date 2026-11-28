import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { createModels, normalizeContext } from "@earendil-works/pi-ai";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { configureWebSubscriptionRuntime } from "../src/agent/subscription-runtime.ts";
import { nativeSubscriptionModels, refreshSubscriptionModels, subscriptionScope } from "../src/agent/subscription-bridge.ts";
import { piEngineForSpec } from "../src/agent/models.ts";
const require = createRequire(import.meta.url);
const { createSubscriptions } = require("../electron/subscriptions.cjs");
const native = githubCopilotProvider();
const manual = native.getModels().find((model) => model.api === "anthropic-messages")!;
const automatic = native.getModels().find((model) => model.api === "openai-completions")!;
const token = "private-fixture-auto-session";
const context = normalizeContext({ messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] });

function fixture() {
	let state: any = { version: 1, allowBackgroundUse: true, connectionId: "00000000-0000-4000-8000-000000000001", credential: { type: "oauth", access: "tid=fixture;proxy-ep=proxy.individual.githubcopilot.com;", refresh: "private-refresh", expires: Date.now() + 48 * 3600000, availableModelIds: [manual.id] } };
	let sessions = 0, unavailable = false, pool = [automatic.id];
	const owner = createSubscriptions({
		sdk: { createModels, githubCopilotProvider, xaiProvider },
		stores: {
			"github-copilot": { read: async () => state, write: async (next: unknown) => { state = next; } },
			xai: { read: async () => ({ version: 1, allowBackgroundUse: true }), write: async () => {} },
		},
		fetch: async (input: string, init: RequestInit) => {
			const request = new Request(input, init);
			assert.equal(request.url, "https://api.individual.githubcopilot.com/models/session");
			assert.equal(request.method, "POST");
			assert.equal(request.headers.get("x-github-api-version"), "2026-06-01");
			assert.equal(request.headers.get("authorization"), `Bearer ${state.credential.access}`);
			assert.deepEqual(await request.json(), { auto_mode: { model_hints: ["auto"] } });
			sessions++;
			if (unavailable) return new Response(null, { status: 503 });
			return Response.json({ available_models: pool, expires_at: Math.floor(Date.now() / 1000) + 3600, session_token: token });
		},
		openExternal: async () => { throw new Error("Unexpected sign-in"); },
	});
	return { owner, state: () => state, sessions: () => sessions, setPool: (ids: string[]) => { pool = ids; }, fail: () => { unavailable = true; } };
}

test("explicit Auto uses its authorized session and actual model; public state and persistence never contain the session token", async () => {
	const f = fixture(); await f.owner.ready;
	configureWebSubscriptionRuntime(async (_channel, op, fields) => op === "snapshot" ? f.owner.snapshot({ ...fields, prepareAuto: true }) : f.owner.lease(fields.scope, fields.background));
	try {
		await refreshSubscriptionModels();
		const alias = nativeSubscriptionModels().find((model) => model.id === "copilot-auto")!;
		assert(alias);
		assert.equal(alias.name, "Copilot Auto");
		assert.equal(alias.contextWindow, automatic.contextWindow);
		assert.equal(alias.api, automatic.api);
		assert(!nativeSubscriptionModels().some((model) => model.id === automatic.id), "Auto permission must not grant manual access");
		for (const value of [await f.owner.snapshot(), await f.owner.status(), f.state()]) assert(!JSON.stringify(value).includes(token));
		assert.equal(f.sessions(), 1, "catalog polling reuses the private session");
		const engine = piEngineForSpec({ provider: "github-copilot-subscription", id: "copilot-auto" }, false);
		let dispatched = 0;
		const response = await engine.streamFn(engine.model, context, {
			fetch: async (input, init) => {
				const request = new Request(input, init);
				assert.equal(new URL(request.url).pathname, "/chat/completions");
				assert.equal(request.headers.get("copilot-session-token"), token);
				assert.equal(request.headers.get("x-github-api-version"), "2026-06-01");
				assert.equal(JSON.parse(await request.text()).model, automatic.id);
				dispatched++;
				return new Response('data: {"id":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\ndata: {"id":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
			},
		}).result();
		assert.equal(response.stopReason, "stop");
		assert.equal(response.model, automatic.id);
		assert.match((response as typeof response & { lhNotice: string }).lhNotice, new RegExp(`Copilot Auto selected .*${automatic.id}`));
		assert.match(JSON.stringify(response.content), /OK/);
		assert(!JSON.stringify(response).includes(token));
		assert.equal(dispatched, 1);
		const manualScope = subscriptionScope("github-copilot", manual.id);
		const manualLease = await f.owner.lease(manualScope, false);
		assert.equal(manualLease.auth.headers?.["Copilot-Session-Token"], undefined);
		await f.owner.consent("github-copilot", false); await refreshSubscriptionModels();
		await assert.rejects(f.owner.lease(subscriptionScope("github-copilot", "copilot-auto"), true), (error: any) => error.code === "background");
		await f.owner.disconnect("github-copilot"); await refreshSubscriptionModels();
		assert(!nativeSubscriptionModels().some((model) => model.id === "copilot-auto"));
	} finally { f.owner.close(); }
});

test("Auto expiry renews the selected model and invalidates old scopes without dispatching another model for a manual pin", async (t) => {
	const f = fixture(); await f.owner.ready;
	try {
		const first = await f.owner.snapshot({ prepareAuto: true });
		const status = first.statuses[0];
		const old = { providerId: status.providerId, connectionId: status.connectionId, epoch: status.epoch, authorityRevision: status.authorityRevision, selectedModelId: "copilot-auto" };
		const now = Date.now();
		f.setPool([manual.id]);
		const clock = t.mock.method(Date, "now", () => now + 3600_000);
		try {
			const next = await f.owner.snapshot({ prepareAuto: true });
			assert.equal(f.sessions(), 2);
			const alias = next.models["github-copilot"].find((model: any) => model.id === "copilot-auto")!;
			assert.equal(alias.api, manual.api);
			assert.equal(alias.contextWindow, manual.contextWindow);
			await assert.rejects(f.owner.lease(old, false), (error: any) => error.code === "stale");
		} finally { clock.mock.restore(); }
	} finally { f.owner.close(); }
});

test("failed Auto initialization leaves manual access intact and backs off repeated catalog polls", async () => {
	const f = fixture(); f.fail(); await f.owner.ready;
	try {
		const first = await f.owner.snapshot({ prepareAuto: true }), second = await f.owner.snapshot({ prepareAuto: true });
		assert(first.statuses[0].connected);
		assert(second.models["github-copilot"].some((model: any) => model.id === manual.id));
		assert(!second.models["github-copilot"].some((model: any) => model.id === "copilot-auto"));
		assert.equal(f.sessions(), 1);
	} finally { f.owner.close(); }
});
