import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import {
	ANTIGRAVITY_REQUEST_HEADER,
	type AntigravityActionRequest,
	type AntigravityStatus,
} from "../src/core/contracts/antigravity.ts";

const dataDir = mkdtempSync(path.join(tmpdir(), "lh-antigravity-http-test-"));
process.env.LH_DATA_DIR = dataDir;
after(() => rmSync(dataDir, { recursive: true, force: true }));
const { antigravityResponse, createAntigravityController } = await import("../src/server/antigravity/http.ts");
const { createAntigravityAccountManager } = await import("../src/server/antigravity/account.ts");
const { createAntigravityInstallation } = await import("../src/server/antigravity/installation.ts");

const origin = "http://localhost:3000";
const status: AntigravityStatus = {
	enabled: false,
	platformSupported: true,
	runtime: { state: "not-installed", version: null, latestVersion: null },
	accounts: [],
	activeAccountId: null,
	models: [],
	modelsUpdatedAt: null,
};

function request(method: "GET" | "POST", headers: Record<string, string> = {}, body: unknown = { action: "install" }) {
	return new Request(`${origin}/api/antigravity`, {
		method,
		headers: { [ANTIGRAVITY_REQUEST_HEADER]: "1", ...headers },
		...(method === "POST" ? { body: JSON.stringify(body) } : {}),
	});
}

const forbiddenDeps = {
	enabled: () => assert.fail("must not check opt-in"),
	readStatus: () => assert.fail("must not read status"),
	runAction: () => assert.fail("must not dispatch an action"),
};

for (const method of ["GET", "POST"] as const) {
	for (const headers of [
		{ origin: "https://attacker.invalid" },
		{ origin: "null" },
		{ "sec-fetch-site": "cross-site", origin },
		{ [ANTIGRAVITY_REQUEST_HEADER]: "" },
		{ origin: "https://attacker.invalid", "x-forwarded-host": "attacker.invalid", "x-forwarded-proto": "https" },
	] as Record<string, string>[]) {
		test(`unsafe Antigravity ${method} ${JSON.stringify(headers)} is rejected`, async () => {
			const response = await antigravityResponse(request(method, headers), forbiddenDeps);
			assert.equal(response.status, 403);
			assert.equal(response.headers.get("cache-control"), "no-store");
			assert.equal(response.headers.get("access-control-allow-origin"), null);
		});
	}
}

test("a same-origin GET can read disabled status with no cache", async () => {
	const response = await antigravityResponse(request("GET", { origin, "sec-fetch-site": "same-origin" }), {
		...forbiddenDeps,
		readStatus: () => status,
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.deepEqual(await response.json(), status);
});

test("normal status polls do not request a release check", async () => {
	const checks: boolean[] = [];
	const deps = {
		...forbiddenDeps,
		readStatus: (checkUpdates: boolean) => {
			checks.push(checkUpdates);
			return status;
		},
	};
	const poll = request("GET", { origin });
	const updateCheck = new Request(`${poll.url}?checkUpdates=1`, { headers: poll.headers });
	assert.equal((await antigravityResponse(poll, deps)).status, 200);
	assert.equal((await antigravityResponse(updateCheck, deps)).status, 200);
	assert.deepEqual(checks, [false, true]);
});

test("disabled settings and unsupported commands never dispatch an action", async () => {
	const disabled = await antigravityResponse(request("POST", { origin }), { ...forbiddenDeps, enabled: () => false });
	assert.equal(disabled.status, 403);
	for (const body of [{ action: "unknown-action" }, {}, null]) {
		const unsupported = await antigravityResponse(request("POST", { origin }, body), { ...forbiddenDeps, enabled: () => true });
		assert.equal(unsupported.status, 400);
	}
});

for (const [body, code] of [
	[{ action: "install" }, 202],
	[{ action: "update" }, 202],
	[{ action: "sign-in", accountId: "acc-1" }, 202],
	[{ action: "remove" }, 200],
	[{ action: "refresh", accountId: "acc-1" }, 200],
	[{ action: "add-account", name: "Work" }, 200],
	[{ action: "rename-account", accountId: "acc-1", name: "Personal" }, 200],
	[{ action: "activate", accountId: "acc-1" }, 200],
	[{ action: "submit-code", accountId: "acc-1", code: "abc" }, 200],
	[{ action: "cancel-sign-in", accountId: "acc-1" }, 200],
	[{ action: "sign-out", accountId: "acc-1" }, 200],
	[{ action: "remove-account", accountId: "acc-1" }, 200],
] as const) {
	test(`same-origin ${body.action} dispatches once and returns ${code}`, async () => {
		const calls: AntigravityActionRequest[] = [];
		const response = await antigravityResponse(request("POST", { origin }, body), {
			...forbiddenDeps,
			enabled: () => true,
			runAction: (req) => {
				calls.push(req);
				return { ...status, enabled: true };
			},
		});
		assert.deepEqual(calls, [body]);
		assert.equal(response.status, code);
		assert.equal(response.headers.get("cache-control"), "no-store");
	});
}

test("controller returns 404 for unknown accountId and 400 for invalid name", async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "lh-agy-ctrl-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const accounts = createAntigravityAccountManager({ directory: dir, getRuntime: () => null, onCatalogChange: () => {} });
	const installation = createAntigravityInstallation({ directory: path.join(dir, "runtime") });
	const controller = createAntigravityController({ enabled: () => true, accounts, installation });
	const deps = { enabled: () => true, readStatus: controller.readStatus, runAction: controller.runAction };

	const missing = await antigravityResponse(request("POST", { origin }, { action: "activate", accountId: "does-not-exist" }), deps);
	assert.equal(missing.status, 404);

	const badName = await antigravityResponse(request("POST", { origin }, { action: "add-account", name: "   " }), deps);
	assert.equal(badName.status, 400);

	const tooLong = await antigravityResponse(request("POST", { origin }, { action: "add-account", name: "x".repeat(41) }), deps);
	assert.equal(tooLong.status, 400);

	const added = await antigravityResponse(request("POST", { origin }, { action: "add-account", name: "  Paid  " }), deps);
	assert.equal(added.status, 200);
	const body = await added.json() as AntigravityStatus;
	assert.equal(body.accounts.length, 1);
	assert.equal(body.accounts[0]!.name, "Paid");
	assert.equal(body.accounts[0]!.active, true);
	assert.equal(body.activeAccountId, body.accounts[0]!.id);
	assert.equal(JSON.stringify(body).includes(dir), false);
});
