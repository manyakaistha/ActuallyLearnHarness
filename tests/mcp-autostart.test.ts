import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { renderToStaticMarkup } from "react-dom/server";

const initialDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-mcp-autostart-boot-")));
const initialConfig = path.join(initialDir, "data-location.json");
const initialAuth = path.join(initialDir, "auth.json");
fs.writeFileSync(initialAuth, "{}\n", { mode: 0o600 });
process.env.LH_DATA_DIR = initialDir;
process.env.LH_DATA_CONFIG_FILE = initialConfig;
process.env.LH_AUTH_FILE = initialAuth;

const { setActiveDataDir, SETTINGS_FILE } = await import("../config.ts");
const { ensureStoreId } = await import("../electron/data-location.cjs");
const { startMcpHttp } = await import("../src/mcp/http.ts");
const { createMcpServer } = await import("../src/mcp/server.ts");
const { mcpHttpConfigSnippets } = await import("../src/core/mcp-config.ts");
const { createDataSync } = await import("../src/server/data-sync.ts");
const { IntegrationsSection } = await import("../components/settings/integrations-section.tsx");
const {
	MCP_CREDENTIALS_FILENAME,
	getMcpStatus,
	initializeMcpRuntime,
	regenerateMcpToken,
	revealMcpToken,
	stopMcpRuntime,
} = await import("../src/server/mcp-runtime.ts");
const { integrationsGet, integrationsPost, integrationsPut } = await import("../src/server/mcp-config.ts");

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const port = (srv.address() as { port: number }).port;
			srv.close(() => resolve(port));
		});
		srv.on("error", reject);
	});
}

function makeDataDir(courseName: string): { dir: string; storeId: string } {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-mcp-autostart-dir-")));
	fs.mkdirSync(path.join(dir, "chats"));
	fs.mkdirSync(path.join(dir, "graph"));
	fs.writeFileSync(
		path.join(dir, "graph", "courses.json"),
		JSON.stringify({
			version: 1,
			courses: [{ id: `course_${courseName.toLowerCase()}`, name: courseName, includes: [], folders: [], createdAt: "2026-12-01T00:00:00Z" }],
			membership: {},
			folderFiles: {},
			sessionFiles: {},
		}),
	);
	const storeId = ensureStoreId(dir);
	return { dir, storeId };
}

async function connectAndListCourses(url: string, token: string) {
	const client = new Client({ name: "autostart-test", version: "1" });
	try {
		await client.connect(
			new StreamableHTTPClientTransport(new URL(url), {
				requestInit: { headers: { Authorization: `Bearer ${token}` } },
			}),
		);
		const tools = (await client.listTools()).tools;
		const res = await client.callTool({ name: "list_courses", arguments: {} });
		assert.ok(!res.isError, JSON.stringify(res));
		const block = (res.content as Array<{ type: string; text: string }>)[0]!;
		const page = JSON.parse(block.text) as { text: string };
		const courses = JSON.parse(page.text) as Array<{ name: string }>;
		return { tools, courses };
	} finally {
		await client.close();
	}
}

test("startMcpHttp preserves auth, origin, method, path, and close behavior", async (t) => {
	const { dir, storeId } = makeDataDir("HttpUnit");
	t.after(() => {
		setActiveDataDir(initialDir, { configuredDir: null });
		fs.rmSync(dir, { recursive: true, force: true });
	});
	setActiveDataDir(dir, { storeId });
	const token = "a".repeat(64);
	const server = await startMcpHttp({ port: 0, token, dataDir: dir, storeId });
	try {
		assert.equal((await fetch(server.url, { method: "POST" })).status, 401);
		assert.equal((await fetch(server.url, { method: "POST", headers: { Authorization: `Bearer ${"b".repeat(64)}` } })).status, 401);
		assert.equal((await fetch(server.url, { method: "POST", headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" } })).status, 403);
		assert.equal((await fetch(`http://127.0.0.1:${server.port}/other`, { method: "POST", headers: { Authorization: `Bearer ${token}` } })).status, 404);
		assert.equal((await fetch(server.url, { method: "GET", headers: { Authorization: `Bearer ${token}` } })).status, 405);
		const { tools, courses } = await connectAndListCourses(server.url, token);
		assert.equal(tools.length, 13);
		assert.equal(courses[0]?.name, "HttpUnit");
	} finally {
		await server.close();
	}
	await assert.rejects(fetch(server.url, { method: "POST" }));
});

test("runtime lifecycle: enable, auth, disable, port move, token regenerate, data-folder switch, and port-in-use recovery", async (t) => {
	const { dir: dirA, storeId: storeIdA } = makeDataDir("Alpha");
	const { dir: dirB, storeId: storeIdB } = makeDataDir("Beta");
	const occupied = net.createServer();
	t.after(async () => {
		await stopMcpRuntime();
		await new Promise<void>((resolve) => (occupied.listening ? occupied.close(() => resolve()) : resolve()));
		setActiveDataDir(initialDir, { configuredDir: null });
		fs.rmSync(dirA, { recursive: true, force: true });
		fs.rmSync(dirB, { recursive: true, force: true });
	});

	setActiveDataDir(dirA, { storeId: storeIdA });
	const initStatus = await initializeMcpRuntime();
	assert.equal(initStatus.enabled, false);
	assert.equal(initStatus.running, false);
	assert.equal(initStatus.hasToken, false);
	assert.equal(initStatus.url, null);

	const port1 = await freePort();
	const putRes = await integrationsPut(
		new Request("http://localhost:3000/api/settings/integrations", {
			method: "PUT",
			headers: { "content-type": "application/json", host: "localhost:3000" },
			body: JSON.stringify({ enabled: true, port: port1 }),
		}),
	);
	assert.equal(putRes.status, 200);
	const enabledBody = (await putRes.json()) as Record<string, unknown>;
	assert.equal(enabledBody.enabled, true);
	assert.equal(enabledBody.port, port1);
	assert.equal(enabledBody.running, true);
	assert.equal(enabledBody.url, `http://127.0.0.1:${port1}/mcp`);
	assert.equal(enabledBody.hasToken, true);
	assert.equal("token" in enabledBody, false);

	const credPathA = path.join(dirA, MCP_CREDENTIALS_FILENAME);
	assert.equal(fs.existsSync(credPathA), true);
	assert.equal(fs.statSync(credPathA).mode & 0o777, 0o600);
	const token1 = revealMcpToken()!;
	assert.match(token1, /^[0-9a-f]{64}$/);
	const savedSettings = fs.readFileSync(path.join(dirA, "settings.json"), "utf8");
	assert.doesNotMatch(savedSettings, new RegExp(token1));

	// GET never exposes the actual token
	const getRes = integrationsGet(new Request("http://localhost:3000/api/settings/integrations", { headers: { host: "localhost:3000" } }));
	assert.equal(getRes.status, 200);
	const getText = await getRes.text();
	assert.doesNotMatch(getText, new RegExp(token1));

	// Wrong/missing token -> 401; valid token -> initialize + tools/list + list_courses
	const url1 = `http://127.0.0.1:${port1}/mcp`;
	assert.equal((await fetch(url1, { method: "POST" })).status, 401);
	assert.equal((await fetch(url1, { method: "POST", headers: { Authorization: "Bearer wrong-token" } })).status, 401);
	const firstRead = await connectAndListCourses(url1, token1);
	assert.equal(firstRead.tools.length, 13);
	assert.equal(firstRead.courses[0]?.name, "Alpha");

	// Port change moves listener and closes old port
	const port2 = await freePort();
	const moveRes = await integrationsPut(
		new Request("http://localhost:3000/api/settings/integrations", {
			method: "PUT",
			headers: { "content-type": "application/json", host: "localhost:3000" },
			body: JSON.stringify({ enabled: true, port: port2 }),
		}),
	);
	assert.equal(moveRes.status, 200);
	const url2 = `http://127.0.0.1:${port2}/mcp`;
	await assert.rejects(fetch(url1, { method: "POST", headers: { Authorization: `Bearer ${token1}` } }));
	assert.equal((await connectAndListCourses(url2, token1)).courses[0]?.name, "Alpha");

	// Regenerate rotates token; old token gets 401, new token succeeds
	const regenStatus = await regenerateMcpToken();
	assert.equal(regenStatus.running, true);
	const token2 = revealMcpToken()!;
	assert.match(token2, /^[0-9a-f]{64}$/);
	assert.notEqual(token2, token1);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal((await fetch(url2, { method: "POST", headers: { Authorization: `Bearer ${token1}` } })).status, 401);
	assert.equal((await connectAndListCourses(url2, token2)).courses[0]?.name, "Alpha");

	// Data folder switch restarts server for the new folder
	const portB = await freePort();
	fs.writeFileSync(path.join(dirB, "settings.json"), JSON.stringify({ version: 1, mcp: { enabled: true, port: portB } }));
	setActiveDataDir(dirB, { storeId: storeIdB });
	// Wait for serialized onDataDirChange reconciliation
	const expectedUrlB = `http://127.0.0.1:${portB}/mcp`;
	let statusB = getMcpStatus();
	for (let i = 0; i < 40 && (!statusB.running || statusB.url !== expectedUrlB); i++) {
		await new Promise((r) => setTimeout(r, 25));
		statusB = getMcpStatus();
	}
	assert.equal(statusB.running, true);
	assert.equal(statusB.port, portB);
	assert.equal(statusB.url, expectedUrlB);
	const tokenB = revealMcpToken()!;
	assert.match(tokenB, /^[0-9a-f]{64}$/);
	assert.notEqual(tokenB, token2);
	await assert.rejects(fetch(url2, { method: "POST", headers: { Authorization: `Bearer ${token2}` } }));
	const readB = await connectAndListCourses(`http://127.0.0.1:${portB}/mcp`, tokenB);
	assert.equal(readB.courses[0]?.name, "Beta");

	// Disable closes port and retains mcp-credentials.json
	const disableRes = await integrationsPut(
		new Request("http://localhost:3000/api/settings/integrations", {
			method: "PUT",
			headers: { "content-type": "application/json", host: "localhost:3000" },
			body: JSON.stringify({ enabled: false, port: portB }),
		}),
	);
	assert.equal(disableRes.status, 200);
	const disabledBody = (await disableRes.json()) as Record<string, unknown>;
	assert.equal(disabledBody.running, false);
	assert.equal(disabledBody.hasToken, true);
	await assert.rejects(fetch(`http://127.0.0.1:${portB}/mcp`, { method: "POST" }));

	// Port in use: records status error and does NOT throw on startup/re-enable
	const busyPort = await freePort();
	await new Promise<void>((resolve) => occupied.listen(busyPort, "127.0.0.1", resolve));
	await stopMcpRuntime();
	fs.writeFileSync(path.join(dirB, "settings.json"), JSON.stringify({ version: 1, mcp: { enabled: true, port: busyPort } }));
	const conflictStatus = await initializeMcpRuntime();
	assert.equal(conflictStatus.enabled, true);
	assert.equal(conflictStatus.running, false);
	assert.equal(conflictStatus.url, null);
	assert.match(conflictStatus.error ?? "", /already in use/i);
});

test("API enforces validation and same-origin/reveal guards", async (t) => {
	const { dir, storeId } = makeDataDir("ApiGuard");
	t.after(async () => {
		await stopMcpRuntime();
		setActiveDataDir(initialDir, { configuredDir: null });
		fs.rmSync(dir, { recursive: true, force: true });
	});
	setActiveDataDir(dir, { storeId });
	await initializeMcpRuntime();

	const badPort = await integrationsPut(
		new Request("http://localhost:3000/api/settings/integrations", {
			method: "PUT",
			headers: { "content-type": "application/json", host: "localhost:3000" },
			body: JSON.stringify({ enabled: true, port: 80 }),
		}),
	);
	assert.equal(badPort.status, 400);

	const noTokenYet = await integrationsPost(
		new Request("http://localhost:3000/api/settings/integrations", {
			method: "POST",
			headers: { "content-type": "application/json", host: "localhost:3000" },
			body: JSON.stringify({ action: "reveal-token" }),
		}),
	);
	assert.equal(noTokenYet.status, 404);

	const crossOrigin = await integrationsPost(
		new Request("http://localhost:3000/api/settings/integrations", {
			method: "POST",
			headers: { "content-type": "application/json", host: "localhost:3000", origin: "https://evil.example" },
			body: JSON.stringify({ action: "reveal-token" }),
		}),
	);
	assert.equal(crossOrigin.status, 403);

	const port = await freePort();
	await integrationsPut(
		new Request("http://localhost:3000/api/settings/integrations", {
			method: "PUT",
			headers: { "content-type": "application/json", host: "localhost:3000" },
			body: JSON.stringify({ enabled: true, port }),
		}),
	);
	const reveal = await integrationsPost(
		new Request("http://localhost:3000/api/settings/integrations", {
			method: "POST",
			headers: { "content-type": "application/json", host: "localhost:3000", "sec-fetch-site": "same-origin", origin: "http://localhost:3000" },
			body: JSON.stringify({ action: "reveal-token" }),
		}),
	);
	assert.equal(reveal.status, 200);
	const { token } = (await reveal.json()) as { token: string };
	assert.match(token, /^[0-9a-f]{64}$/);
});

test("mcp-credentials.json is excluded from GitHub sync and unreadable by the MCP server", async (t) => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-mcp-creds-guard-")));
	t.after(async () => {
		await stopMcpRuntime();
		setActiveDataDir(initialDir, { configuredDir: null });
		fs.rmSync(root, { recursive: true, force: true });
	});

	const remote = path.join(root, "remote.git");
	const store = path.join(root, "store");
	fs.mkdirSync(remote);
	fs.mkdirSync(store);
	fs.mkdirSync(path.join(store, "chats"));
	fs.mkdirSync(path.join(store, "graph"));
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git(remote, "init", "--bare", "-b", "main");
	git(store, "init", "-b", "main");
	git(store, "config", "user.name", "Sync Test");
	git(store, "config", "user.email", "sync@example.invalid");

	const secretToken = "deadbeef".repeat(8);
	fs.writeFileSync(path.join(store, "graph", "courses.json"), JSON.stringify({ version: 1, courses: [], membership: {}, folderFiles: {}, sessionFiles: {} }));

	// 1. Excluded from GitHub sync
	const sync = createDataSync({
		directory: store,
		configFile: path.join(root, "sync-config.json"),
		resolveConflict: async () => { throw new Error("unexpected"); },
	});
	await sync.init(pathToFileURL(remote).href);
	fs.writeFileSync(path.join(store, MCP_CREDENTIALS_FILENAME), JSON.stringify({ token: secretToken }) + "\n", { mode: 0o600 });
	await sync.push();
	const tracked = git(store, "ls-files", "-z").split("\0").filter(Boolean);
	assert.equal(tracked.includes(MCP_CREDENTIALS_FILENAME), false);
	// Even if forced/unignored, sync refuses to commit it
	git(store, "add", "-f", MCP_CREDENTIALS_FILENAME);
	await assert.rejects(sync.push(), /Secret guard/);
	git(store, "reset", "HEAD", "--", MCP_CREDENTIALS_FILENAME);

	// 2. Unreadable by MCP server tools (even if registered as source or misplaced in chats)
	fs.writeFileSync(path.join(store, "chats", "mcp-credentials.json"), JSON.stringify({ id: "mcp-credentials", title: secretToken, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", messages: [] }));
	fs.writeFileSync(
		path.join(store, "graph", "sources.json"),
		JSON.stringify({ src_mcp_cred: { id: "src_mcp_cred", filePath: path.join(store, MCP_CREDENTIALS_FILENAME), importedAt: "2026-12-01T00:00:00Z" } }),
	);
	setActiveDataDir(store, { configuredDir: null });
	const mcp = createMcpServer(null, store);
	const port = await freePort();
	const httpServer = await startMcpHttp({ port, token: "f".repeat(64), dataDir: store });
	const client = new Client({ name: "cred-guard-test", version: "1" });
	try {
		await client.connect(
			new StreamableHTTPClientTransport(new URL(httpServer.url), {
				requestInit: { headers: { Authorization: `Bearer ${"f".repeat(64)}` } },
			}),
		);
		const listed = await client.callTool({ name: "list_sources", arguments: {} });
		assert.doesNotMatch(JSON.stringify(listed), /mcp-credentials/);
		const read = await client.callTool({ name: "read_source", arguments: { id: "src_mcp_cred" } });
		assert.equal(read.isError, true);
		const sessionRead = await client.callTool({ name: "get_session", arguments: { id: "mcp-credentials" } });
		assert.equal(sessionRead.isError, true);
		const sessionList = await client.callTool({ name: "list_sessions", arguments: {} });
		assert.doesNotMatch(JSON.stringify(sessionList), new RegExp(secretToken));
	} finally {
		await client.close();
		await httpServer.close();
		await mcp.close();
	}
});

test("HTTP client snippets and IntegrationsSection SSR markup", () => {
	const snippets = mcpHttpConfigSnippets("http://127.0.0.1:3333/mcp", "tok_123");
	assert.equal(snippets.length, 3);
	assert.equal(snippets[0]!.text, 'claude mcp add --transport http learnharness http://127.0.0.1:3333/mcp --header "Authorization: Bearer tok_123"');
	assert.match(snippets[1]!.text, /\[mcp_servers\.learnharness\]/);
	assert.match(snippets[1]!.text, /\[mcp_servers\.learnharness\.http_headers\]/);
	const gemini = JSON.parse(snippets[2]!.text);
	assert.equal(gemini.mcpServers.learnharness.httpUrl, "http://127.0.0.1:3333/mcp");
	assert.equal(gemini.mcpServers.learnharness.headers.Authorization, "Bearer tok_123");

	const html = renderToStaticMarkup(React.createElement(IntegrationsSection));
	assert.match(html, /data-testid="section-integrations"/);
	assert.match(html, /Loading integrations/);
});
