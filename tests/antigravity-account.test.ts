import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

import { antigravityPiModel } from "../src/agent/antigravity/provider.ts";
import {
	antigravityCatalogRevision,
	configureAntigravitySource,
	trackAntigravityTempDir,
} from "../src/agent/antigravity/runtime-source.ts";
import { createAntigravityStreamFunction } from "../src/agent/antigravity/stream.ts";
import { piModels } from "../src/agent/models.ts";
import {
	antigravityLoginResponse,
	createAntigravityAccountManager,
	parseAntigravityAuthorizationUrl,
} from "../src/server/antigravity/account.ts";
import { createAntigravityController } from "../src/server/antigravity/http.ts";
import { createAntigravityInstallation } from "../src/server/antigravity/installation.ts";
import type { SpawnAcp } from "../src/agent/antigravity/acp-client.ts";
import type { Message } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";

const fake = fileURLToPath(new URL("./fixtures/antigravity/fake-agy.mjs", import.meta.url));

function makeFakeSpawn(envOverrides: Record<string, string | undefined> = {}, logDir?: string): {
	spawnAcp: SpawnAcp;
	spawnLogin: SpawnAcp;
	logs: string[];
} {
	const logs: string[] = [];
	const doSpawn: SpawnAcp = (_binary, args, options) => {
		const log = logDir ? path.join(logDir, `agy-${logs.length}.log`) : undefined;
		if (log) logs.push(log);
		return spawn(process.execPath, [fake, ...args], {
			cwd: options.cwd,
			env: {
				...options.env,
				...(log ? { FAKE_AGY_LOG: log } : {}),
				...envOverrides,
			},
			stdio: "pipe",
		});
	};
	return { spawnAcp: doSpawn, spawnLogin: doSpawn, logs };
}

test("Google authorization link and login code validation", () => {
	const validUrl = "https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=state_123";
	const parsed = parseAntigravityAuthorizationUrl(validUrl);
	assert.deepEqual(parsed, {
		authorizationUrl: validUrl,
		redirectUri: "https://antigravity.google/oauth-callback",
		state: "state_123",
	});

	for (const badUrl of [
		"https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s",
		"https://evil.invalid/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s",
		"https://user:pass@accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s",
		"https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s#frag",
		"https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2F&response_type=code&state=s",
		"https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=token&state=s",
		"https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s&state=s2",
		`https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=${"a".repeat(513)}`,
		`${validUrl} extra`,
		validUrl + "a".repeat(16_400),
	]) {
		assert.equal(parseAntigravityAuthorizationUrl(badUrl), null, `expected invalid: ${badUrl.slice(0, 80)}`);
	}

	assert.equal(antigravityLoginResponse(parsed!, "  4/0A_code.val~1-2  "), "4/0A_code.val~1-2");
	const callback = "https://antigravity.google/oauth-callback?code=my-code-123&state=state_123";
	assert.equal(antigravityLoginResponse(parsed!, callback), callback);

	for (const badResponse of [
		"",
		"   ",
		"has spaces",
		"has\nnewline",
		"https://antigravity.google/oauth-callback?code=my-code&state=wrong",
		"https://antigravity.google/oauth-callback?code=&state=state_123",
		"https://antigravity.google/oauth-callback?state=state_123",
		"https://evil.invalid/oauth-callback?code=my-code&state=state_123",
		"https://antigravity.google/oauth-callback?code=a&code=b&state=state_123",
	]) {
		assert.equal(antigravityLoginResponse(parsed!, badResponse), undefined, `expected invalid code: ${badResponse}`);
	}
});

test("legacy single-account profile migrates idempotently to Account 1", (t) => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "lh-agy-migrate-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const oldProfile = path.join(dir, "profile");
	fs.mkdirSync(path.join(oldProfile, "sub"), { recursive: true });
	fs.writeFileSync(path.join(oldProfile, "sub", "marker.txt"), "kept");
	fs.writeFileSync(path.join(dir, "account.json"), JSON.stringify({ tier: "Google AI Pro", signedInAt: 12345 }));
	const oldCatalog = {
		models: [{ id: "gemini-4-neon", name: "Neon", thinkingLevels: ["medium"], contextWindow: 1_048_576 }],
		contextWindow: 1_048_576,
		updatedAt: 999,
	};
	fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify(oldCatalog));

	const manager = createAntigravityAccountManager({ directory: dir, getRuntime: () => null, onCatalogChange: () => {} });
	const store = manager.readAccountsStore();
	assert.equal(store.version, 1);
	assert.equal(store.accounts.length, 1);
	const acc = store.accounts[0]!;
	assert.equal(acc.name, "Account 1");
	assert.equal(acc.tier, "Google AI Pro");
	assert.equal(store.activeId, acc.id);
	assert.equal(fs.existsSync(oldProfile), false);
	assert.equal(fs.existsSync(path.join(dir, "account.json")), false);
	assert.equal(fs.existsSync(path.join(dir, "models.json")), false);

	const hash = createHash("sha256").update(acc.id).digest("hex");
	const accountDir = path.join(dir, "accounts", hash);
	assert.equal(fs.readFileSync(path.join(accountDir, "sub", "marker.txt"), "utf8"), "kept");
	assert.deepEqual(manager.readAccountCatalog(acc.id), oldCatalog);
	assert.equal(fs.statSync(path.join(dir, "accounts.json")).mode & 0o777, 0o600);

	// Starts signed out (no token file)
	const statuses = manager.allAccountStatuses();
	assert.equal(statuses.accounts[0]!.state, "signed-out");

	// Idempotent second read
	const again = createAntigravityAccountManager({ directory: dir, getRuntime: () => null, onCatalogChange: () => {} }).readAccountsStore();
	assert.deepEqual(again, store);
});

test("account add, rename, activate, remove, and symlink refusal", async (t) => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "lh-agy-crud-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	let catalogUpdates = 0;
	const manager = createAntigravityAccountManager({
		directory: dir,
		getRuntime: () => null,
		onCatalogChange: () => { catalogUpdates++; },
	});

	const a = manager.addAccount("  Paid  ");
	const b = manager.addAccount("Student");
	const c = manager.addAccount("Backup");
	assert.equal(manager.readAccountsStore().activeId, a.id);

	manager.renameAccount(b.id, "Personal");
	assert.equal(manager.readAccountsStore().accounts[1]!.name, "Personal");

	const revBefore = catalogUpdates;
	manager.activateAccount(b.id);
	assert.equal(manager.readAccountsStore().activeId, b.id);
	assert.ok(catalogUpdates > revBefore);

	// Symlinked token file is treated as signed-out and refused on sign-out deletion
	const bHash = createHash("sha256").update(b.id).digest("hex");
	const bAcp = path.join(dir, "accounts", bHash, "antigravity-acp");
	fs.mkdirSync(bAcp, { recursive: true });
	const secretTarget = path.join(dir, "outside.json");
	fs.writeFileSync(secretTarget, JSON.stringify({ id_token_email: "leak@example.com", token: { access_token: "tok" } }));
	fs.symlinkSync(secretTarget, path.join(bAcp, "antigravity-oauth-token"));
	assert.deepEqual(manager.readTokenStatus(b.id), { signedIn: false, email: null });
	await assert.rejects(() => manager.signOutAccount(b.id), /symlink/);
	assert.equal(fs.existsSync(secretTarget), true);

	// Remove active account b -> next account c becomes active
	fs.rmSync(path.join(dir, "accounts", bHash), { recursive: true, force: true });
	await manager.removeAccount(b.id);
	assert.equal(manager.readAccountsStore().activeId, c.id);

	// Symlinked account dir refuses removal
	const cHash = createHash("sha256").update(c.id).digest("hex");
	const cDir = path.join(dir, "accounts", cHash);
	const outsideDir = path.join(dir, "outside-dir");
	fs.mkdirSync(outsideDir);
	fs.symlinkSync(outsideDir, cDir);
	await assert.rejects(() => manager.removeAccount(c.id), /symlink/);
	assert.equal(fs.existsSync(outsideDir), true);
	fs.unlinkSync(cDir);

	// Removing remaining accounts -> activeId becomes null
	await manager.removeAccount(c.id);
	assert.equal(manager.readAccountsStore().activeId, a.id);
	await manager.removeAccount(a.id);
	assert.equal(manager.readAccountsStore().activeId, null);
});

test("end-to-end sign-in, model discovery, sign-out, and fallback sign-out with fake-agy", async (t) => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "lh-agy-signin-"));
	const logDir = path.join(dir, "logs");
	fs.mkdirSync(logDir);
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const fakeBin = path.join(dir, "agy");
	fs.writeFileSync(fakeBin, "fake");

	const { spawnAcp, spawnLogin, logs } = makeFakeSpawn({
		FAKE_AGY_EMAIL: "alice@example.com",
		FAKE_AGY_TIER: "Google AI Ultra",
		FAKE_AGY_MODELS: JSON.stringify([
			{ modelId: "gemini-3.8-flash-low" },
			{ modelId: "gemini-3.8-flash-high" },
			{ modelId: "gpt-oss-120b-medium" },
		]),
		FAKE_AGY_CONFIG_OPTIONS: JSON.stringify([
			{ id: "model", options: [{ value: "gemini-3.8-flash", name: "Flash" }, { value: "gpt-oss-120b-medium", name: "GPT OSS" }] },
		]),
		FAKE_AGY_CONTEXT_WINDOWS: JSON.stringify({
			"gemini-3.8-flash-low": 1_048_576,
			"gpt-oss-120b-medium": 131_072,
		}),
	}, logDir);

	const oldDisplay = process.env.DISPLAY;
	const oldWayland = process.env.WAYLAND_DISPLAY;
	process.env.DISPLAY = ":0";
	process.env.WAYLAND_DISPLAY = "wayland-0";
	t.after(() => {
		if (oldDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = oldDisplay;
		if (oldWayland === undefined) delete process.env.WAYLAND_DISPLAY; else process.env.WAYLAND_DISPLAY = oldWayland;
	});

	let activeCatalogRev = 0;
	const manager = createAntigravityAccountManager({
		directory: dir,
		getRuntime: () => ({ version: "1.5.12", binary: fakeBin }),
		spawnAcp,
		spawnLogin,
		onCatalogChange: () => { activeCatalogRev++; },
	});
	const installation = createAntigravityInstallation({ directory: path.join(dir, "runtime") });
	const controller = createAntigravityController({ enabled: () => true, accounts: manager, installation });

	const acc = manager.addAccount("Primary");
	manager.startSignIn(acc.id);

	// Wait for authorizationUrl
	const deadline = Date.now() + 5_000;
	while (!manager.allAccountStatuses().accounts[0]?.signIn?.awaitingCode) {
		assert.ok(Date.now() < deadline, "timed out waiting for auth link");
		await sleep(10);
	}
	let st = controller.status();
	assert.equal(st.accounts[0]!.state, "signing-in");
	assert.equal(st.accounts[0]!.operation, "sign-in");
	assert.match(st.accounts[0]!.signIn?.authorizationUrl ?? "", /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);

	// Per-account lock rejects concurrent refresh on same account
	await assert.rejects(() => manager.refreshAccountModels(acc.id), /already in progress/);
	// Runtime update/remove refuses while account operation runs
	await assert.rejects(() => controller.runAction({ action: "remove" }), /account operation is in progress/);

	// Bad code returns 400
	assert.throws(() => manager.submitSignInCode(acc.id, "bad code with space"), (e: any) => e.status === 400 && e.message === "That doesn't look like an Antigravity sign-in code.");

	// Valid code completes flow
	manager.submitSignInCode(acc.id, "4/0A_valid_code");
	const finishDeadline = Date.now() + 5_000;
	while (manager.allAccountStatuses().accounts[0]?.operation === "sign-in") {
		assert.ok(Date.now() < finishDeadline, "timed out waiting for sign-in completion");
		await sleep(10);
	}

	st = controller.status();
	const accStatus = st.accounts[0]!;
	assert.equal(accStatus.state, "signed-in");
	assert.equal(accStatus.email, "alice@example.com");
	assert.equal(accStatus.tier, "Google AI Ultra");
	assert.equal(accStatus.models.length, 2);
	assert.equal(accStatus.models[0]!.contextWindow, 1_048_576);
	assert.equal(accStatus.models[1]!.contextWindow, 131_072);
	assert.ok(activeCatalogRev > 0);
	// No paths, tokens, codes, or raw CLI output in status
	const statusJson = JSON.stringify(st);
	assert.equal(statusJson.includes(dir), false);
	assert.equal(statusJson.includes("fake-access-token"), false);
	assert.equal(statusJson.includes("fake-refresh-token"), false);
	assert.equal(statusJson.includes("4/0A_valid_code"), false);

	// Verify file permissions and env isolation on --login
	const hash = createHash("sha256").update(acc.id).digest("hex");
	const accountDir = path.join(dir, "accounts", hash);
	const acpDir = path.join(accountDir, "antigravity-acp");
	const tokenPath = path.join(acpDir, "antigravity-oauth-token");
	assert.equal(fs.statSync(accountDir).mode & 0o777, 0o700);
	assert.equal(fs.statSync(acpDir).mode & 0o777, 0o700);
	assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
	assert.equal(fs.readFileSync(path.join(acpDir, "settings.json"), "utf8"), '{"auth":{"type":"oauth-personal"}}\n');

	const loginLog = JSON.parse(fs.readFileSync(logs[0]!, "utf8").trim().split("\n")[0]!);
	assert.equal(loginLog.env.DISPLAY, undefined);
	assert.equal(loginLog.env.WAYLAND_DISPLAY, undefined);
	assert.equal(loginLog.env.SSH_CONNECTION, "127.0.0.1 0 127.0.0.1 0");
	assert.equal(loginLog.env.GEMINI_HOME, accountDir);
	assert.ok(loginLog.argv.includes("--login"));

	// Sign-out via ACP logout deletes token and clears tier
	await manager.signOutAccount(acc.id);
	assert.equal(fs.existsSync(tokenPath), false);
	const afterOut = manager.allAccountStatuses().accounts[0]!;
	assert.equal(afterOut.state, "signed-out");
	assert.equal(afterOut.email, null);
	assert.equal(afterOut.tier, null);

	// Fallback sign-out when ACP logout capability is absent deletes token file
	fs.writeFileSync(tokenPath, JSON.stringify({ id_token_email: "bob@example.com", token: { access_token: "tok" } }), { mode: 0o600 });
	const noLogout = makeFakeSpawn({ FAKE_AGY_NO_LOGOUT: "1" });
	const managerNoLogout = createAntigravityAccountManager({
		directory: dir,
		getRuntime: () => ({ version: "1.5.12", binary: fakeBin }),
		spawnAcp: noLogout.spawnAcp,
	});
	await managerNoLogout.signOutAccount(acc.id);
	assert.equal(fs.existsSync(tokenPath), false);
});

test("sign-in bad code, invalid URL, cancel, and hints", async (t) => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "lh-agy-signin-err-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const fakeBin = path.join(dir, "agy");
	fs.writeFileSync(fakeBin, "fake");

	// 1. Bad code exit 1
	{
		const { spawnAcp, spawnLogin } = makeFakeSpawn();
		const m = createAntigravityAccountManager({ directory: dir, getRuntime: () => ({ version: "1.5.12", binary: fakeBin }), spawnAcp, spawnLogin });
		const acc = m.addAccount("One");
		m.startSignIn(acc.id);
		while (!m.allAccountStatuses().accounts[0]?.signIn?.awaitingCode) await sleep(10);
		m.submitSignInCode(acc.id, "bad-code");
		while (m.allAccountStatuses().accounts[0]?.operation === "sign-in") await sleep(10);
		const st = m.allAccountStatuses().accounts[0]!;
		assert.equal(st.state, "error");
		assert.equal(st.error, "Antigravity could not finish Google sign-in. Start sign-in again.");
	}

	// 2. Invalid URL
	{
		const { spawnAcp, spawnLogin } = makeFakeSpawn({ FAKE_AGY_LOGIN_MODE: "bad-url" });
		const m = createAntigravityAccountManager({ directory: dir, getRuntime: () => ({ version: "1.5.12", binary: fakeBin }), spawnAcp, spawnLogin });
		const acc = m.addAccount("Two");
		m.startSignIn(acc.id);
		while (m.allAccountStatuses().accounts.find(a => a.id === acc.id)?.operation === "sign-in") await sleep(10);
		const st = m.allAccountStatuses().accounts.find(a => a.id === acc.id)!;
		assert.equal(st.state, "error");
		assert.equal(st.error, "Antigravity returned an invalid Google sign-in link.");
	}

	// 3. Startup & network hints + cancel
	{
		const { spawnAcp, spawnLogin } = makeFakeSpawn({ FAKE_AGY_LOGIN_MODE: "no-output" });
		const m = createAntigravityAccountManager({
			directory: dir,
			getRuntime: () => ({ version: "1.5.12", binary: fakeBin }),
			spawnAcp,
			spawnLogin,
			startupHintMs: 30,
		});
		const acc = m.addAccount("Three");
		m.startSignIn(acc.id);
		const startupDeadline = Date.now() + 3_000;
		while (!m.allAccountStatuses().accounts.find(a => a.id === acc.id)?.signIn?.hint) {
			assert.ok(Date.now() < startupDeadline, "timed out waiting for startup hint");
			await sleep(15);
		}
		assert.equal(m.allAccountStatuses().accounts.find(a => a.id === acc.id)?.signIn?.hint, "Antigravity has not started after 90 seconds. Its runtime may be stuck starting on this machine.");
		await m.cancelSignIn(acc.id);
		assert.equal(m.allAccountStatuses().accounts.find(a => a.id === acc.id)?.state, "signed-out");
	}
	{
		const { spawnAcp, spawnLogin } = makeFakeSpawn({ FAKE_AGY_LOGIN_MODE: "no-link" });
		const m = createAntigravityAccountManager({
			directory: dir,
			getRuntime: () => ({ version: "1.5.12", binary: fakeBin }),
			spawnAcp,
			spawnLogin,
			startupHintMs: 5_000,
			networkHintMs: 30,
		});
		const acc = m.addAccount("Four");
		m.startSignIn(acc.id);
		const hintDeadline = Date.now() + 3_000;
		while (!m.allAccountStatuses().accounts.find(a => a.id === acc.id)?.signIn?.hint) {
			assert.ok(Date.now() < hintDeadline, "timed out waiting for network hint");
			await sleep(15);
		}
		assert.equal(m.allAccountStatuses().accounts.find(a => a.id === acc.id)?.signIn?.hint, "Antigravity has not reached Google after 30 seconds. Check this machine's network connection. Broken IPv6 is a common cause.");
		await m.cancelSignIn(acc.id);
	}
});

test("failover selection skips signed-out, paused, busy, and missing-model accounts and clears expired pauses", async (t) => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "lh-agy-failover-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const fakeBin = path.join(dir, "agy");
	fs.writeFileSync(fakeBin, "fake");

	let clock = 1_000_000;
	const manager = createAntigravityAccountManager({
		directory: dir,
		getRuntime: () => ({ version: "1.5.12", binary: fakeBin }),
		now: () => clock,
		onCatalogChange: () => {},
	});

	const a = manager.addAccount("A");
	const b = manager.addAccount("B-signed-out");
	const c = manager.addAccount("C-no-model");
	const d = manager.addAccount("D-expired-pause");
	const e = manager.addAccount("E-busy");

	const seedAccount = (id: string, email: string | null, modelIds: string[]) => {
		manager.prepareAccountProfile(id);
		const hash = createHash("sha256").update(id).digest("hex");
		const acp = path.join(dir, "accounts", hash, "antigravity-acp");
		if (email) {
			fs.writeFileSync(path.join(acp, "antigravity-oauth-token"), JSON.stringify({ id_token_email: email, token: { access_token: "tok" } }), { mode: 0o600 });
		}
		fs.writeFileSync(
			path.join(dir, "accounts", hash, "models.json"),
			JSON.stringify({ models: modelIds.map(m => ({ id: m, name: m, thinkingLevels: ["medium"] })), contextWindow: 1000, updatedAt: 1 }),
			{ mode: 0o600 },
		);
	};

	seedAccount(a.id, "a@example.com", ["gemini-4-neon"]);
	seedAccount(b.id, null, ["gemini-4-neon"]);
	seedAccount(c.id, "c@example.com", ["other-model"]);
	seedAccount(d.id, "d@example.com", ["gemini-4-neon"]);
	seedAccount(e.id, "e@example.com", ["gemini-4-neon"]);

	// Mark D with an expired pause and E as busy
	const store = manager.readAccountsStore();
	store.accounts.find(x => x.id === d.id)!.pausedUntil = clock - 10;
	fs.writeFileSync(path.join(dir, "accounts.json"), JSON.stringify(store));
	manager.accountOps.set(e.id, "refresh");

	const res = manager.handleQuotaFailover({
		accountId: a.id,
		modelId: "gemini-4-neon",
		pausedUntil: clock + 60_000,
		triedAccountIds: new Set([a.id]),
	});
	assert.equal(res.switched?.accountName, "D-expired-pause");
	assert.equal(manager.readAccountsStore().activeId, d.id);
	// Expired pause on D was cleared
	assert.equal(manager.readAccountsStore().accounts.find(x => x.id === d.id)?.pausedUntil, undefined);

	// Now fail D too -> E is busy -> all eligible accounts exhausted (omits B signed-out, C lacking model, E unpaused/busy)
	const exhausted = manager.handleQuotaFailover({
		accountId: d.id,
		modelId: "gemini-4-neon",
		pausedUntil: clock + 120_000,
		triedAccountIds: new Set([a.id, d.id]),
	});
	assert.equal(exhausted.switched, null);
	assert.match(exhausted.exhaustedMessage ?? "", /^Every Antigravity account is out of quota\. A resets \d\d:\d\d; D-expired-pause resets \d\d:\d\d\.$/);
	manager.accountOps.delete(e.id);
});

test("busy account fails fast on turn launch and startup sweeps only inactive temp run dirs", async (t) => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "lh-agy-tmp-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const fakeBin = path.join(dir, "agy");
	fs.writeFileSync(fakeBin, "fake");

	const staleRun = path.join(dir, "tmp", "abcd12345678", "run-stale");
	const activeRun = path.join(dir, "tmp", "abcd12345678", "run-active");
	fs.mkdirSync(staleRun, { recursive: true });
	fs.mkdirSync(activeRun, { recursive: true });
	const untrack = trackAntigravityTempDir(activeRun);
	t.after(untrack);

	const manager = createAntigravityAccountManager({ directory: dir, getRuntime: () => ({ version: "1.5.12", binary: fakeBin }) });
	manager.initialize();
	assert.equal(fs.existsSync(staleRun), false);
	assert.equal(fs.existsSync(activeRun), true);

	const acc = manager.addAccount("BusyAccount");
	manager.accountOps.set(acc.id, "sign-in");
	const launch = manager.resolveLaunch(true);
	assert.equal(launch.ok, false);
	if (!launch.ok) {
		assert.equal(launch.reason, "busy");
		assert.equal(launch.message, "Antigravity account BusyAccount is busy signing in/out. Try again in a moment.");
	}

	// Verify stream wired with global source fails fast on busy account
	configureAntigravitySource({
		launchSpec: () => null,
		resolveLaunch: () => manager.resolveLaunch(true),
	});
	const stream = createAntigravityStreamFunction();
	const model = antigravityPiModel({ id: "gemini-3.8-flash", name: "Flash", thinkingLevels: [] }, null);
	const hi: Message = { role: "user", content: "hi", timestamp: 0 };
	const events = [];
	for await (const ev of stream(model, normalizeContext({ systemPrompt: "s", messages: [hi] }))) events.push(ev);
	const last = events.at(-1);
	assert.ok(last?.type === "error");
	assert.equal(last.error.errorMessage, "Antigravity account BusyAccount is busy signing in/out. Try again in a moment.");
	manager.accountOps.delete(acc.id);
});

test("piModels re-registers active account models when catalog revision bumps", (t) => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "lh-agy-pimodels-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const manager = createAntigravityAccountManager({ directory: dir, getRuntime: () => null });
	const a = manager.addAccount("A");
	const b = manager.addAccount("B");
	const writeModels = (id: string, modelId: string) => {
		manager.prepareAccountProfile(id);
		const hash = createHash("sha256").update(id).digest("hex");
		fs.writeFileSync(
			path.join(dir, "accounts", hash, "models.json"),
			JSON.stringify({ models: [{ id: modelId, name: modelId, thinkingLevels: [] }], contextWindow: 1000, updatedAt: 1 }),
		);
	};
	writeModels(a.id, "model-a");
	writeModels(b.id, "model-b");
	manager.syncActiveCatalog();
	const rev1 = antigravityCatalogRevision();
	assert.ok(piModels().getModel("antigravity", "model-a"));
	assert.equal(piModels().getModel("antigravity", "model-b"), undefined);

	manager.activateAccount(b.id);
	assert.ok(antigravityCatalogRevision() > rev1);
	assert.ok(piModels().getModel("antigravity", "model-b"));
	assert.equal(piModels().getModel("antigravity", "model-a"), undefined);
});
