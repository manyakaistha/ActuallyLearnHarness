import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lh-wispr-flow-")));
const authDir = path.join(tempRoot, "auth-store");
const dataDir = path.join(tempRoot, "data");
const authFile = path.join(authDir, "auth.json");
await fs.mkdir(authDir, { recursive: true });
await fs.mkdir(dataDir, { recursive: true });
await fs.writeFile(authFile, "{}\n", { mode: 0o600 });

const priorEnv = {
	LH_AUTH_FILE: process.env.LH_AUTH_FILE,
	LH_DATA_DIR: process.env.LH_DATA_DIR,
	LH_DATA_CONFIG_FILE: process.env.LH_DATA_CONFIG_FILE,
	HOME: process.env.HOME,
};
process.env.LH_AUTH_FILE = authFile;
process.env.LH_DATA_DIR = dataDir;
delete process.env.LH_DATA_CONFIG_FILE;

after(async () => {
	for (const [k, v] of Object.entries(priorEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	await fs.rm(tempRoot, { recursive: true, force: true });
});

const sensitivePaths = await import("../electron/sensitive-paths.cjs");
const dataLocation = await import("../electron/data-location.cjs");
const {
	WISPR_FLOW_CREDENTIALS_FILENAME,
	disconnectWisprFlow,
	getWisprFlowAccessToken,
	getWisprFlowStatus,
	startWisprFlowConnect,
} = await import("../src/server/wispr-flow-auth.ts");
const {
	getWisprFlowNoteDetail,
	listWisprFlowFolders,
	searchWisprFlowNotes,
	testWisprFlowConnection,
} = await import("../src/server/wispr-flow-mcp.ts");
const {
	WISPR_SOURCES_SUBDIR,
	formatWisprNoteMarkdown,
	importWisprFlowNotes,
	WisprImportInputError,
} = await import("../src/server/wispr-flow-import.ts");
const { fileAccessPolicy } = await import("../src/server/file-access.ts");
const { resolvePolicy } = await import("../src/agent/tools/file-access.ts");
const { resolveSourcePath, isProtectedSourcePath } = await import("../src/agent/tools/fs-shared.ts");
const { courseFileSourceId } = await import("../src/server/course-sources.ts");
const { stores } = await import("../src/server/stores.ts");
const { SETTINGS_FILE } = await import("../config.ts");
const { GET: routeStatusGet, POST: routeStatusPost } = await import("../app/api/integrations/wispr-flow/route.ts");
const { GET: routeNotesGet, POST: routeNotesPost } = await import("../app/api/integrations/wispr-flow/notes/route.ts");

interface MockOAuthState {
	issuerUrl: string;
	mcpUrl: string;
	registeredClients: Array<{ client_id: string; redirect_uris: string[]; client_name?: string }>;
	authCodes: Map<string, { clientId: string; redirectUri: string; codeChallenge: string; resource?: string }>;
	validAccessTokens: Set<string>;
	refreshTokens: Map<string, { clientId: string; resource?: string }>;
	revokedTokens: string[];
	nextExpiresIn: number;
	tokenCounter: number;
	refreshCalls: number;
	failNextRefreshInvalidGrant: boolean;
	requireResourceParam: boolean;
	onToolCall?: (toolName: string, args: Record<string, unknown>) => void;
}

async function startMockOAuthAndMcpServer(): Promise<{
	state: MockOAuthState;
	close: () => Promise<void>;
}> {
	const state: MockOAuthState = {
		issuerUrl: "",
		mcpUrl: "",
		registeredClients: [],
		authCodes: new Map(),
		validAccessTokens: new Set(),
		refreshTokens: new Map(),
		revokedTokens: [],
		nextExpiresIn: 3600,
		tokenCounter: 0,
		refreshCalls: 0,
		failNextRefreshInvalidGrant: false,
		requireResourceParam: true,
	};

	const buildMcpServer = () => {
		const mcp = new McpServer({ name: "mock-wispr-flow", version: "1.0.0" });
		mcp.registerTool(
			"list_folders",
			{
				description: "List Wispr Flow folders",
				inputSchema: {
					limit: z.number().optional(),
				},
			},
			async (args) => {
				state.onToolCall?.("list_folders", args);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								folders: [
									{ id: "fld_lectures", name: "CS Lectures", note_count: 2 },
									{ id: "fld_research", name: "Research Ideas", note_count: 1, shared: true },
								],
							}),
						},
					],
				};
			},
		);

		mcp.registerTool(
			"search_notes",
			{
				description: "Search or list Wispr Flow notes",
				inputSchema: {
					query: z.string().optional(),
					folder_id: z.string().optional(),
					limit: z.number().optional(),
				},
			},
			async (args) => {
				state.onToolCall?.("search_notes", args);
				const allNotes = [
					{
						id: "note_1",
						title: "Attention Is All You Need",
						folder_id: "fld_lectures",
						folder_name: "CS Lectures",
						created_at: "2026-12-01T10:00:00Z",
						kind: "meeting",
						snippet: "Self-attention scales quadratically with sequence length.",
					},
					{
						id: "note_2",
						title: "Gradient Descent Dynamics",
						folder_id: "fld_lectures",
						folder_name: "CS Lectures",
						created_at: "2026-12-02T11:00:00Z",
						kind: "note",
						snippet: "Learning rate warmup stabilizes early steps.",
					},
					{
						id: "note_3",
						title: "Memory Consolidation Scratchpad",
						folder_id: "fld_research",
						folder_name: "Research Ideas",
						created_at: "2026-12-03T12:00:00Z",
						kind: "scratchpad",
						snippet: "Spaced repetition intervals.",
					},
				];
				let filtered = allNotes;
				if (args.folder_id) {
					filtered = filtered.filter((n) => n.folder_id === args.folder_id);
				}
				if (args.query) {
					const q = args.query.toLowerCase();
					filtered = filtered.filter(
						(n) => n.title.toLowerCase().includes(q) || n.snippet.toLowerCase().includes(q),
					);
				}
				if (args.limit !== undefined) {
					filtered = filtered.slice(0, args.limit);
				}
				return {
					content: [{ type: "text", text: JSON.stringify({ notes: filtered }) }],
				};
			},
		);

		mcp.registerTool(
			"get_note",
			{
				description: "Read a single note detail",
				inputSchema: {
					note_id: z.string(),
					include_transcript: z.boolean().optional(),
				},
			},
			async (args) => {
				state.onToolCall?.("get_note", args);
				const details: Record<string, Record<string, unknown>> = {
					note_1: {
						id: "note_1",
						title: "Attention Is All You Need",
						folder_id: "fld_lectures",
						folder_name: "CS Lectures",
						created_at: "2026-12-01T10:00:00Z",
						summary: "Transformers replace recurrence with multi-head self-attention.",
						notes: "Key-value-query projections allow parallel token mixing.",
						action_items: ["Derive scaled dot-product attention", "Check positional encoding"],
						...(args.include_transcript ? { transcript: "Speaker A: Why divide by sqrt(d_k)?\nSpeaker B: To keep softmax gradients healthy." } : {}),
					},
					note_2: {
						id: "note_2",
						title: "Gradient Descent Dynamics",
						folder_id: "fld_lectures",
						folder_name: "CS Lectures",
						created_at: "2026-12-02T11:00:00Z",
						summary: "Momentum smooths high-curvature oscillations.",
						notes: "Check condition number of the Hessian.",
						// Omit transcript here so get_transcript fallback is exercised too!
					},
					note_3: {
						id: "note_3",
						title: "Memory Consolidation Scratchpad",
						folder_id: "fld_research",
						folder_name: "Research Ideas",
						created_at: "2026-12-03T12:00:00Z",
						notes: "Combine active recall with visual concept graphs.",
					},
				};
				const item = details[args.note_id];
				if (!item) {
					return { isError: true, content: [{ type: "text", text: `Note not found: ${args.note_id}` }] };
				}
				return {
					content: [{ type: "text", text: JSON.stringify(item) }],
				};
			},
		);

		mcp.registerTool(
			"get_transcript",
			{
				description: "Fetch transcript for a note",
				inputSchema: {
					note_id: z.string(),
				},
			},
			async (args) => {
				state.onToolCall?.("get_transcript", args);
				if (args.note_id === "note_2") {
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									segments: [
										{ speaker: "Prof", text: "Notice how SGD oscillates along the steep axis." },
									],
								}),
							},
						],
					};
				}
				return { content: [{ type: "text", text: "" }] };
			},
		);

		return mcp;
	};

	const readBody = (req: http.IncomingMessage): Promise<string> =>
		new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			req.on("error", reject);
		});

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", state.issuerUrl || "http://127.0.0.1");

		if (url.pathname === "/.well-known/oauth-protected-resource/mcp" || url.pathname === "/.well-known/oauth-protected-resource") {
			res.writeHead(200, { "Content-Type": "application/json" }).end(
				JSON.stringify({
					resource: state.mcpUrl,
					authorization_servers: [state.issuerUrl],
					scopes_supported: ["openid", "offline_access", "notes:read"],
				}),
			);
			return;
		}

		if (url.pathname === "/.well-known/oauth-authorization-server") {
			res.writeHead(200, { "Content-Type": "application/json" }).end(
				JSON.stringify({
					issuer: state.issuerUrl,
					authorization_endpoint: `${state.issuerUrl}/oauth/authorize`,
					token_endpoint: `${state.issuerUrl}/oauth/token`,
					registration_endpoint: `${state.issuerUrl}/oauth/register`,
					revocation_endpoint: `${state.issuerUrl}/oauth/revoke`,
					scopes_supported: ["openid", "offline_access", "notes:read"],
					code_challenge_methods_supported: ["S256"],
				}),
			);
			return;
		}

		if (url.pathname === "/oauth/register" && req.method === "POST") {
			const body = JSON.parse(await readBody(req)) as { client_name?: string; redirect_uris?: string[] };
			const clientId = `dyn_client_${state.registeredClients.length + 1}`;
			state.registeredClients.push({
				client_id: clientId,
				redirect_uris: body.redirect_uris ?? [],
				client_name: body.client_name,
			});
			res.writeHead(201, { "Content-Type": "application/json" }).end(
				JSON.stringify({
					client_id: clientId,
					client_name: body.client_name,
					redirect_uris: body.redirect_uris,
					token_endpoint_auth_method: "none",
				}),
			);
			return;
		}

		if (url.pathname === "/oauth/authorize" && req.method === "GET") {
			const clientId = url.searchParams.get("client_id") ?? "";
			const redirectUri = url.searchParams.get("redirect_uri") ?? "";
			const codeChallenge = url.searchParams.get("code_challenge") ?? "";
			const method = url.searchParams.get("code_challenge_method");
			const oauthState = url.searchParams.get("state") ?? "";
			const resource = url.searchParams.get("resource") ?? undefined;
			assert.equal(method, "S256");
			assert.ok(codeChallenge.length >= 43);
			if (state.requireResourceParam) {
				assert.equal(resource, state.mcpUrl);
			}
			const code = `code_${randomUUID()}`;
			state.authCodes.set(code, { clientId, redirectUri, codeChallenge, resource });
			const callback = new URL(redirectUri);
			callback.searchParams.set("code", code);
			callback.searchParams.set("state", oauthState);
			res.writeHead(302, { Location: callback.toString() }).end();
			return;
		}

		if (url.pathname === "/oauth/token" && req.method === "POST") {
			const form = new URLSearchParams(await readBody(req));
			const grantType = form.get("grant_type");
			if (grantType === "authorization_code") {
				const code = form.get("code") ?? "";
				const codeVerifier = form.get("code_verifier") ?? "";
				const clientId = form.get("client_id") ?? "";
				const redirectUri = form.get("redirect_uri") ?? "";
				const resource = form.get("resource") ?? undefined;
				const stored = state.authCodes.get(code);
				if (!stored || stored.clientId !== clientId || stored.redirectUri !== redirectUri) {
					res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" }));
					return;
				}
				const expectedChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
				if (expectedChallenge !== stored.codeChallenge) {
					res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" }));
					return;
				}
				state.authCodes.delete(code);
				state.tokenCounter += 1;
				const accessToken = `access_${state.tokenCounter}`;
				const refreshToken = `refresh_${state.tokenCounter}`;
				state.validAccessTokens.add(accessToken);
				state.refreshTokens.set(refreshToken, { clientId, resource });
				res.writeHead(200, { "Content-Type": "application/json" }).end(
					JSON.stringify({
						access_token: accessToken,
						refresh_token: refreshToken,
						token_type: "Bearer",
						expires_in: state.nextExpiresIn,
					}),
				);
				return;
			}
			if (grantType === "refresh_token") {
				state.refreshCalls += 1;
				const refreshToken = form.get("refresh_token") ?? "";
				if (state.failNextRefreshInvalidGrant || !state.refreshTokens.has(refreshToken)) {
					state.failNextRefreshInvalidGrant = false;
					res.writeHead(400, { "Content-Type": "application/json" }).end(
						JSON.stringify({ error: "invalid_grant", error_description: "Refresh token revoked" }),
					);
					return;
				}
				const meta = state.refreshTokens.get(refreshToken)!;
				state.refreshTokens.delete(refreshToken);
				state.tokenCounter += 1;
				const accessToken = `access_${state.tokenCounter}`;
				const nextRefresh = `refresh_${state.tokenCounter}`;
				state.validAccessTokens.add(accessToken);
				state.refreshTokens.set(nextRefresh, meta);
				res.writeHead(200, { "Content-Type": "application/json" }).end(
					JSON.stringify({
						access_token: accessToken,
						refresh_token: nextRefresh,
						token_type: "Bearer",
						expires_in: state.nextExpiresIn,
					}),
				);
				return;
			}
			res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "unsupported_grant_type" }));
			return;
		}

		if (url.pathname === "/oauth/revoke" && req.method === "POST") {
			const form = new URLSearchParams(await readBody(req));
			const token = form.get("token");
			if (token) state.revokedTokens.push(token);
			res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
			return;
		}

		if (url.pathname === "/mcp") {
			const authHeader = req.headers.authorization ?? "";
			const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
			if (!token || !state.validAccessTokens.has(token)) {
				res.writeHead(401, {
					"WWW-Authenticate": `Bearer resource_metadata="${state.issuerUrl}/.well-known/oauth-protected-resource/mcp"`,
					"Content-Type": "application/json",
				}).end(JSON.stringify({ error: "unauthorized" }));
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405, { Allow: "POST" }).end();
				return;
			}
			const mcp = buildMcpServer();
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
			res.on("close", () => {
				void mcp.close();
			});
			await mcp.connect(transport);
			await transport.handleRequest(req, res);
			return;
		}

		res.writeHead(404).end();
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	state.issuerUrl = `http://127.0.0.1:${port}`;
	state.mcpUrl = `http://127.0.0.1:${port}/mcp`;

	return {
		state,
		close: async () => {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections?.();
			});
		},
	};
}

describe("Wispr Flow MCP backend", () => {
	beforeEach(async () => {
		await disconnectWisprFlow();
		await fs.rm(path.join(dataDir, "sources"), { recursive: true, force: true });
		await fs.rm(path.join(dataDir, "course-files"), { recursive: true, force: true });
		await fs.rm(path.join(dataDir, "graph"), { recursive: true, force: true });
		await fs.rm(SETTINGS_FILE, { recursive: true, force: true });
	});

	it("protects wispr-flow-credentials.json and temp files in sensitive-paths, data-location, and symlink checks", async () => {
		const credPath = path.join(authDir, WISPR_FLOW_CREDENTIALS_FILENAME);
		const credTemp = path.join(authDir, `${WISPR_FLOW_CREDENTIALS_FILENAME}.${randomUUID()}.tmp`);

		assert.equal(sensitivePaths.isSensitivePath(credPath, tempRoot, authFile), true);
		assert.equal(sensitivePaths.isSensitivePath(credTemp, tempRoot, authFile), true);
		assert.equal(isProtectedSourcePath(credPath, tempRoot), true);
		assert.equal(isProtectedSourcePath(credTemp, tempRoot), true);
		assert.ok(dataLocation.MANAGED_ITEMS.includes("sources"));

		const dummyTarget = path.join(tempRoot, "symlink-target.json");
		await fs.writeFile(dummyTarget, "{}");
		await fs.symlink(dummyTarget, credPath);
		const status = await getWisprFlowStatus();
		assert.equal(status.connected, false);
		assert.match(status.error ?? "", /symlink/i);
		await fs.unlink(credPath);
	});

	it("completes OAuth 2.1 DCR + PKCE + loopback callback, writes 0o600 creds, refreshes tokens, and handles invalid_grant", async () => {
		const mock = await startMockOAuthAndMcpServer();
		try {
			const { authorizationUrl, status: pendingStatus } = await startWisprFlowConnect(mock.state.mcpUrl);
			assert.equal(pendingStatus.connecting, true);
			assert.equal(pendingStatus.connected, false);
			assert.equal(mock.state.registeredClients.length, 1);
			assert.equal(mock.state.registeredClients[0]?.client_name, "LearnHarness Red");

			const callbackRes = await fetch(authorizationUrl);
			assert.equal(callbackRes.status, 200);
			const html = await callbackRes.text();
			assert.match(html, /Connected to Wispr Flow — you can close this tab and return to LearnHarness Red/);

			// Single-use state validation: replaying callback URL fails.
			const parsedAuth = new URL(authorizationUrl);
			const redirectUri = parsedAuth.searchParams.get("redirect_uri")!;
			const replayRes = await fetch(`${redirectUri}?code=fake&state=${parsedAuth.searchParams.get("state")}`).catch(() => null);
			if (replayRes) assert.equal(replayRes.status, 400);

			const connected = await getWisprFlowStatus();
			assert.equal(connected.connected, true);
			assert.equal(connected.connecting, false);
			assert.equal(connected.hasRefreshToken, true);
			assert.equal(connected.serverUrl, mock.state.mcpUrl);

			const credPath = path.join(authDir, WISPR_FLOW_CREDENTIALS_FILENAME);
			const st = await fs.stat(credPath);
			if (process.platform !== "win32") {
				assert.equal(st.mode & 0o777, 0o600);
			}

			// Concurrent forced refresh calls serialize to one token endpoint call.
			const [r1, r2] = await Promise.all([getWisprFlowAccessToken(true), getWisprFlowAccessToken(true)]);
			assert.equal(r1.accessToken, r2.accessToken);
			assert.equal(r1.accessToken, "access_2");
			assert.equal(mock.state.refreshCalls, 1);

			// Proactive refresh when expiresAt <= now + 60_000.
			const rawCreds = JSON.parse(await fs.readFile(credPath, "utf8")) as Record<string, unknown>;
			rawCreds.expiresAt = Date.now() + 10_000;
			await fs.writeFile(credPath, JSON.stringify(rawCreds), { mode: 0o600 });
			const refreshed = await getWisprFlowAccessToken();
			assert.equal(refreshed.accessToken, "access_3");
			assert.equal(mock.state.refreshCalls, 2);

			// invalid_grant clears credentials and surfaces reconnect guidance.
			mock.state.failNextRefreshInvalidGrant = true;
			await assert.rejects(getWisprFlowAccessToken(true), /reconnect in Settings -> Integrations/i);
			assert.equal(fsSync.existsSync(credPath), false);
			const afterInvalid = await getWisprFlowStatus();
			assert.equal(afterInvalid.connected, false);
			assert.match(afterInvalid.error ?? "", /reconnect in Settings -> Integrations/i);

			// Reconnect and test disconnect revocation + deletion.
			const recon = await startWisprFlowConnect(mock.state.mcpUrl);
			assert.equal((await fetch(recon.authorizationUrl)).status, 200);
			const afterDis = await disconnectWisprFlow();
			assert.equal(afterDis.connected, false);
			assert.ok(mock.state.revokedTokens.length >= 1);
			assert.equal(fsSync.existsSync(credPath), false);
		} finally {
			await mock.close();
		}
	});

	it("discovers tools via StreamableHTTP MCP client, retries once on 401, and imports persistent markdown sources", async () => {
		const mock = await startMockOAuthAndMcpServer();
		try {
			const { authorizationUrl } = await startWisprFlowConnect(mock.state.mcpUrl);
			assert.equal((await fetch(authorizationUrl)).status, 200);

			const tested = await testWisprFlowConnection();
			assert.equal(tested.connected, true);
			assert.ok(tested.tools.some((t) => t.name === "list_folders"));
			assert.ok(tested.tools.some((t) => t.name === "search_notes"));
			assert.ok(tested.tools.some((t) => t.name === "get_note"));
			assert.ok(tested.lastCheckedAt !== null);

			// Simulate stale/revoked access token to verify 401 retry with refresh.
			mock.state.validAccessTokens.delete("access_1");
			const folders = await listWisprFlowFolders();
			assert.equal(folders.length, 2);
			assert.equal(folders[0]?.name, "CS Lectures");

			const searched = await searchWisprFlowNotes({ query: "Attention" });
			assert.equal(searched.length, 1);
			assert.equal(searched[0]?.id, "note_1");

			// Detail with embedded transcript vs auxiliary get_transcript tool vs includeTranscript: false.
			const detail1 = await getWisprFlowNoteDetail("note_1");
			assert.match(detail1.transcript ?? "", /softmax gradients/);
			const detail2 = await getWisprFlowNoteDetail("note_2");
			assert.match(detail2.transcript ?? "", /SGD oscillates/);
			const detailNoTranscript = await getWisprFlowNoteDetail("note_1", { includeTranscript: false });
			assert.equal(detailNoTranscript.transcript, undefined);

			// Empty selection is rejected.
			await assert.rejects(importWisprFlowNotes({}), WisprImportInputError);
			await assert.rejects(importWisprFlowNotes({ noteIds: [], folderIds: [] }), WisprImportInputError);

			// Global import into <data>/sources/wispr-flow/ (with dedupe between folderIds + noteIds).
			const importRes = await importWisprFlowNotes({
				folderIds: ["fld_lectures"],
				noteIds: ["note_1"],
				includeTranscript: true,
			});
			assert.equal(importRes.errors.length, 0);
			assert.equal(importRes.imported.length, 2);
			assert.equal(importRes.imported[0]?.updated, false);
			assert.equal(importRes.imported[0]?.includedTranscript, true);
			assert.ok(importRes.imported[0]!.filePath.startsWith(path.join(dataDir, WISPR_SOURCES_SUBDIR)));

			const diskMd = await fs.readFile(importRes.imported[0]!.filePath, "utf8");
			assert.match(diskMd, /^---\ntitle: "Attention Is All You Need"\nsource: wispr-flow/);
			assert.match(diskMd, /## Summary/);
			assert.match(diskMd, /## Action Items/);
			assert.match(diskMd, /## Transcript/);

			// NotesSource persisted in graphStore even without configured LLM models.
			const sources = stores.graphStore.readSources();
			assert.ok(sources.some((s) => s.id === importRes.imported[0]!.sourceId));

			// Re-import updates in place without duplicating files.
			const reimportRes = await importWisprFlowNotes({ noteIds: ["note_1"], includeTranscript: true });
			assert.equal(reimportRes.imported.length, 1);
			assert.equal(reimportRes.imported[0]?.updated, true);
			assert.equal(reimportRes.imported[0]?.filePath, importRes.imported[0]?.filePath);

			// Restricted global fileAccessPolicy automatically grants read-only access to <data>/sources/wispr-flow,
			// while still blocking sensitive files like .env.
			await fs.writeFile(SETTINGS_FILE, JSON.stringify({ version: 1, agent: { fileAccess: { restricted: true, folders: [] } } }));
			const globalPolicy = resolvePolicy(fileAccessPolicy());
			assert.equal(
				resolveSourcePath(importRes.imported[0]!.filePath, globalPolicy),
				await fs.realpath(importRes.imported[0]!.filePath),
			);
			const fakeEnvInsideWispr = path.join(path.dirname(importRes.imported[0]!.filePath), ".env");
			await fs.writeFile(fakeEnvInsideWispr, "SECRET=1\n");
			assert.throws(() => resolveSourcePath(fakeEnvInsideWispr, globalPolicy), /Access denied/);
			await fs.unlink(fakeEnvInsideWispr);

			// Course import writes into <data>/course-files/<courseId>/wispr-flow/... and attaches sessionFiles[chatId].
			stores.courseStore.write({
				version: 1,
				courses: [{ id: "crs_ml", name: "ML", createdAt: new Date().toISOString(), includes: [], folders: [] }],
				membership: { chat_ml: "crs_ml" },
				folderFiles: {},
				sessionFiles: {},
			});
			const courseImport = await importWisprFlowNotes({
				noteIds: ["note_3"],
				courseId: "crs_ml",
				chatId: "chat_ml",
			});
			assert.equal(courseImport.errors.length, 0);
			assert.equal(courseImport.imported.length, 1);
			const importedCourseItem = courseImport.imported[0]!;
			assert.ok(importedCourseItem.filePath.startsWith(path.join(dataDir, "course-files", "crs_ml", "wispr-flow")));
			assert.equal(importedCourseItem.sourceId, courseFileSourceId(importedCourseItem.filePath));

			const courseStateAfter = stores.courseStore.read();
			assert.equal(courseStateAfter.membership[importedCourseItem.sourceId], "crs_ml");
			assert.ok(courseStateAfter.courses[0]?.folders.some((f) => f.managed && f.path === path.resolve(dataDir, "course-files", "crs_ml")));
			assert.ok(courseStateAfter.sessionFiles.chat_ml?.includes(await fs.realpath(importedCourseItem.filePath)));

			// API routes check apiRequestRefusal + Cache-Control: no-store.
			const statusRes = await routeStatusGet(new Request("http://localhost/api/integrations/wispr-flow"));
			assert.equal(statusRes.status, 200);
			assert.equal(statusRes.headers.get("cache-control"), "no-store");
			const blockedRes = await routeStatusGet(new Request("http://evil.example.com/api/integrations/wispr-flow", { headers: { host: "evil.example.com" } }));
			assert.equal(blockedRes.status, 403);
			assert.equal(blockedRes.headers.get("cache-control"), "no-store");

			const foldersRouteRes = await routeNotesGet(new Request("http://localhost/api/integrations/wispr-flow/notes?action=folders"));
			assert.equal(foldersRouteRes.status, 200);
			assert.equal(((await foldersRouteRes.json()) as { folders: unknown[] }).folders.length, 2);

			const notesRouteRes = await routeNotesGet(new Request("http://localhost/api/integrations/wispr-flow/notes?action=notes&query=Gradient"));
			assert.equal(notesRouteRes.status, 200);
			assert.equal(((await notesRouteRes.json()) as { notes: unknown[] }).notes.length, 1);

			const importRouteRes = await routeNotesPost(
				new Request("http://localhost/api/integrations/wispr-flow/notes", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ noteIds: ["note_1"] }),
				}),
			);
			assert.equal(importRouteRes.status, 200);
			assert.equal(((await importRouteRes.json()) as { imported: Array<{ updated: boolean }> }).imported[0]?.updated, true);

			const testPostRes = await routeStatusPost(
				new Request("http://localhost/api/integrations/wispr-flow", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ action: "test" }),
				}),
			);
			assert.equal(testPostRes.status, 200);

			// formatWisprNoteMarkdown omits transcript when includeTranscript=false.
			const mdNoTranscript = formatWisprNoteMarkdown(detail1, { includeTranscript: false });
			assert.doesNotMatch(mdNoTranscript, /## Transcript/);
		} finally {
			await mock.close();
		}
	});
});
