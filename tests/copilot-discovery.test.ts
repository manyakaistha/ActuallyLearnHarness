import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, normalizeContext } from "@earendil-works/pi-ai";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { configureWebSubscriptionRuntime } from "../src/agent/subscription-runtime.ts";
import { refreshSubscriptionModels, nativeSubscriptionModels } from "../src/agent/subscription-bridge.ts";
import { piEngineForSpec } from "../src/agent/models.ts";
const require = createRequire(import.meta.url);
const { createSubscriptions } = require("../electron/subscriptions.cjs");
const { discoverCopilotModels } = require("../electron/copilot-catalog.cjs");

const accountModel = {
	id: "gpt-4.1", name: "GPT-4.1", policy: { state: "enabled" }, model_picker_enabled: false,
	capabilities: { type: "chat", limits: { max_context_window_tokens: 128000, max_output_tokens: 16384 }, supports: { tool_calls: true, streaming: true, vision: true } },
	baseUrl: "https://attacker.invalid", headers: { Authorization: "remote-must-not-be-used" },
};

test("account-only Copilot model reaches the native stream through private owner discovery and lease", async () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-copilot-discovery-"));
	process.env.LH_DATA_DIR = path.join(directory, "data");
	process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
	const { toModelDto } = await import("../src/server/model-catalog.ts");
	const provider = githubCopilotProvider();
	assert(!provider.getModels().some((model) => model.id === accountModel.id));
	let saved = { version: 1, allowBackgroundUse: true, connectionId: "00000000-0000-4000-8000-000000000001", credential: { type: "oauth", access: "tid=fixture;proxy-ep=proxy.individual.githubcopilot.com;", refresh: "fixture-refresh", expires: Date.now() + 3600000, availableModelIds: [accountModel.id] } };
	let catalogs = 0, generations = 0, rejectModel = false;
	const owner = createSubscriptions({
		sdk: { createModels, githubCopilotProvider, xaiProvider },
		stores: {
			"github-copilot": { read: async () => saved, write: async (state: typeof saved) => { saved = state; } },
			xai: { read: async () => ({ version: 1, allowBackgroundUse: true }), write: async () => {} },
		},
		fetch: async (input: string, init: RequestInit) => {
			const request = new Request(input, init);
			if (new URL(request.url).pathname === "/models/session") return new Response(null, { status: 404 });
			assert.equal(request.url, "https://api.individual.githubcopilot.com/models");
			assert.equal(request.headers.get("authorization"), `Bearer ${saved.credential.access}`);
			catalogs++;
			return Response.json({ data: [accountModel] });
		},
		openExternal: async () => { throw new Error("Unexpected sign-in"); },
	});
	await owner.ready;
	configureWebSubscriptionRuntime(async (_channel, op, fields) => op === "snapshot" ? owner.snapshot(fields) : owner.lease(fields.scope, fields.background));
	try {
		await refreshSubscriptionModels();
		const model = nativeSubscriptionModels().find((model) => model.id === accountModel.id)!;
		assert(model);
		assert.equal(model.contextWindow, 128000);
		assert.equal(model.maxTokens, 16384);
		assert.equal(model.baseUrl, "https://api.individual.githubcopilot.com");
		assert.equal(toModelDto(model).cost, null);
		await refreshSubscriptionModels();
		assert.equal(catalogs, 1, "polling reuses the account-scoped discovery");
		const engine = piEngineForSpec({ provider: "github-copilot-subscription", id: accountModel.id }, false);
		const run = () => engine.streamFn(engine.model, normalizeContext({ messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] }), {
			fetch: async (input, init) => {
				const request = new Request(input, init);
				assert.equal(request.url, "https://api.individual.githubcopilot.com/chat/completions");
				assert.equal(request.headers.get("authorization"), `Bearer ${saved.credential.access}`);
				assert.equal(JSON.parse(await request.text()).model, accountModel.id);
				generations++;
				if (rejectModel) return Response.json({ error: { code: "model_not_supported", message: "The requested model is not supported. private-fixture-detail" } }, { status: 400 });
				return new Response('data: {"id":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\ndata: {"id":"fixture","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
			},
		}).result();
		const reply = await run();
		assert.equal(reply.stopReason, "stop");
		assert.match(JSON.stringify(reply.content), /OK/);
		rejectModel = true;
		const rejected = await run();
		assert.equal(rejected.stopReason, "error");
		assert.match(rejected.errorMessage!, /rejected this model.*model_not_supported/);
		assert(!rejected.errorMessage!.includes("private-fixture-detail"));
		assert.equal(generations, 2, "one request per turn; no model substitution or API-key fallback");
		await owner.disconnect("github-copilot");
		await refreshSubscriptionModels();
		assert(!nativeSubscriptionModels().some((model) => model.id === accountModel.id));
	} finally { owner.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("discovery ignores disabled, unrecognized transports and malformed account metadata", () => {
	const native = githubCopilotProvider().getModels();
	const rejected = [
		{ ...accountModel, policy: { state: "disabled" } },
		{ ...accountModel, supported_endpoints: ["https://attacker.invalid"] },
		{ ...accountModel, capabilities: { ...accountModel.capabilities, limits: { max_context_window_tokens: -1, max_output_tokens: 10 } } },
		{ ...accountModel, id: "unknown-model-without-transport" },
	];
	assert.deepEqual(discoverCopilotModels({ data: rejected }, native, "https://api.individual.githubcopilot.com"), []);
});
