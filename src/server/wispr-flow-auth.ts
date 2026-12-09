import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AUTH_FILE } from "../../config.ts";
import { DEFAULT_WISPR_FLOW_MCP_URL, type WisprFlowStatus, type WisprToolInfo } from "../core/contracts/wispr-flow.ts";

export const WISPR_FLOW_CREDENTIALS_FILENAME = "wispr-flow-credentials.json";
const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_LEEWAY_MS = 60_000;
const OAUTH_HTTP_TIMEOUT_MS = 20_000;

export class WisprFlowAuthError extends Error {
	constructor(message: string, readonly code?: string) {
		super(message);
		this.name = "WisprFlowAuthError";
	}
}

interface StoredWisprFlowCredentials {
	version: 1;
	serverUrl: string;
	accessToken: string;
	refreshToken?: string;
	expiresAt?: number;
	clientId: string;
	clientSecret?: string;
	tokenEndpoint: string;
	revocationEndpoint?: string;
	scope?: string;
	tools?: WisprToolInfo[];
	lastCheckedAt?: string | null;
	updatedAt: string;
}

interface ProtectedResourceMetadata {
	resource?: string;
	authorization_servers?: string[];
	scopes_supported?: string[];
}

interface AuthorizationServerMetadata {
	issuer?: string;
	authorization_endpoint: string;
	token_endpoint: string;
	registration_endpoint?: string;
	revocation_endpoint?: string;
	scopes_supported?: string[];
}

interface PendingOAuthSession {
	serverUrl: string;
	state: string;
	codeVerifier: string;
	redirectUri: string;
	clientId: string;
	clientSecret?: string;
	tokenEndpoint: string;
	revocationEndpoint?: string;
	scope: string;
	consumed: boolean;
	server: http.Server;
	timeout: NodeJS.Timeout;
}

interface WisprFlowAuthRuntime {
	pending: PendingOAuthSession | null;
	refreshPromise: Promise<{ accessToken: string; serverUrl: string }> | null;
	lastError: string | null;
	lastCheckedAt: string | null;
	cachedTools: WisprToolInfo[] | null;
}

function authRuntime(): WisprFlowAuthRuntime {
	const g = globalThis as typeof globalThis & { __lhWisprFlowAuth?: WisprFlowAuthRuntime };
	return (g.__lhWisprFlowAuth ??= {
		pending: null,
		refreshPromise: null,
		lastError: null,
		lastCheckedAt: null,
		cachedTools: null,
	});
}

function credentialsFilePath(): string {
	return path.join(/* turbopackIgnore: true */ path.dirname(/* turbopackIgnore: true */ AUTH_FILE), WISPR_FLOW_CREDENTIALS_FILENAME);
}

function isLoopbackHost(hostname: string): boolean {
	const normalized = hostname.toLowerCase();
	return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "[::1]" || normalized === "::1";
}

function isAllowedEndpointUrl(url: URL): boolean {
	if (url.username || url.password) return false;
	if (url.protocol === "https:") return true;
	return url.protocol === "http:" && isLoopbackHost(url.hostname);
}

function validateServerUrl(raw?: string): string {
	const candidate = raw?.trim() ? raw.trim() : DEFAULT_WISPR_FLOW_MCP_URL;
	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		throw new WisprFlowAuthError("Invalid Wispr Flow MCP server URL.");
	}
	if (!isAllowedEndpointUrl(parsed)) {
		throw new WisprFlowAuthError("Wispr Flow MCP server URL must use https:// (or http://localhost / http://127.0.0.1 for local testing).");
	}
	parsed.hash = "";
	return parsed.toString();
}

function validateEndpointString(raw: unknown, label: string): string {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new WisprFlowAuthError(`OAuth server metadata is missing a valid ${label}.`);
	}
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new WisprFlowAuthError(`OAuth server metadata returned an invalid ${label}.`);
	}
	if (!isAllowedEndpointUrl(parsed)) {
		throw new WisprFlowAuthError(`OAuth ${label} must use https:// (or loopback http://).`);
	}
	return parsed.toString();
}

function validateOptionalEndpointString(raw: unknown): string | undefined {
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	try {
		const parsed = new URL(raw);
		return isAllowedEndpointUrl(parsed) ? parsed.toString() : undefined;
	} catch {
		return undefined;
	}
}

function readCredentials(): StoredWisprFlowCredentials | null {
	const file = credentialsFilePath();
	const stat = fs.lstatSync(/* turbopackIgnore: true */ file, { throwIfNoEntry: false });
	if (!stat) return null;
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new WisprFlowAuthError("Unsafe Wispr Flow credentials file (symlinks are not allowed).");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ file, "utf8"));
	} catch {
		throw new WisprFlowAuthError("Wispr Flow credentials file is invalid. Disconnect and reconnect in Settings -> Integrations.");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new WisprFlowAuthError("Wispr Flow credentials file is invalid. Disconnect and reconnect in Settings -> Integrations.");
	}
	const rec = parsed as Partial<StoredWisprFlowCredentials>;
	if (
		rec.version !== 1
		|| typeof rec.serverUrl !== "string"
		|| typeof rec.accessToken !== "string"
		|| !rec.accessToken
		|| typeof rec.clientId !== "string"
		|| !rec.clientId
		|| typeof rec.tokenEndpoint !== "string"
		|| !rec.tokenEndpoint
	) {
		throw new WisprFlowAuthError("Wispr Flow credentials file is incomplete. Disconnect and reconnect in Settings -> Integrations.");
	}
	return rec as StoredWisprFlowCredentials;
}

function removeLeftoverCredentialTemps(file: string): void {
	const dir = path.dirname(/* turbopackIgnore: true */ file);
	const prefix = `${path.basename(file)}.`;
	let entries: string[];
	try {
		entries = fs.readdirSync(/* turbopackIgnore: true */ dir);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.startsWith(prefix) && entry.endsWith(".tmp")) {
			try {
				fs.unlinkSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ dir, entry));
			} catch {
				// Ignore cleanup errors on temp files.
			}
		}
	}
}

function writeCredentials(record: StoredWisprFlowCredentials): void {
	const file = credentialsFilePath();
	const existing = fs.lstatSync(/* turbopackIgnore: true */ file, { throwIfNoEntry: false });
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw new WisprFlowAuthError("Unsafe Wispr Flow credentials file (symlinks are not allowed).");
	}
	const dir = path.dirname(/* turbopackIgnore: true */ file);
	fs.mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true, mode: 0o700 });
	const temp = `${file}.${randomUUID()}.tmp`;
	const payload = `${JSON.stringify(record, null, "\t")}\n`;
	let fd: number | null = null;
	try {
		fd = fs.openSync(/* turbopackIgnore: true */ temp, "wx", 0o600);
		fs.fchmodSync(fd, 0o600);
		fs.writeFileSync(fd, payload, "utf8");
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = null;
		fs.renameSync(/* turbopackIgnore: true */ temp, file);
	} finally {
		if (fd !== null) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
		try { fs.unlinkSync(/* turbopackIgnore: true */ temp); } catch { /* ignore */ }
	}
}

function deleteCredentialsFile(): void {
	const file = credentialsFilePath();
	try {
		fs.unlinkSync(/* turbopackIgnore: true */ file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	removeLeftoverCredentialTemps(file);
}

function sanitizeTools(tools: readonly WisprToolInfo[] | undefined): WisprToolInfo[] {
	if (!Array.isArray(tools)) return [];
	const out: WisprToolInfo[] = [];
	for (const tool of tools) {
		if (!tool || typeof tool.name !== "string" || !tool.name) continue;
		out.push(typeof tool.description === "string" && tool.description ? { name: tool.name, description: tool.description } : { name: tool.name });
	}
	return out;
}

function closePendingSession(session: PendingOAuthSession | null): void {
	if (!session) return;
	clearTimeout(session.timeout);
	try {
		session.server.close();
		session.server.closeAllConnections?.();
	} catch {
		// Ignore close errors.
	}
	const rt = authRuntime();
	if (rt.pending === session) {
		rt.pending = null;
	}
}

function parseWwwAuthenticate(header: string | null): { resourceMetadataUrl?: string; scope?: string } {
	if (!header) return {};
	const resourceMatch = /\bresource_metadata="([^"]+)"/i.exec(header);
	const scopeMatch = /\bscope="([^"]+)"/i.exec(header);
	return {
		...(resourceMatch?.[1] ? { resourceMetadataUrl: resourceMatch[1] } : {}),
		...(scopeMatch?.[1] ? { scope: scopeMatch[1] } : {}),
	};
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; json: unknown; text: string; headers: Headers }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), OAUTH_HTTP_TIMEOUT_MS);
	timer.unref?.();
	try {
		const res = await fetch(url, {
			...init,
			signal: init?.signal ?? controller.signal,
		});
		const text = await res.text();
		let json: unknown = null;
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			json = null;
		}
		return { ok: res.ok, status: res.status, json, text, headers: res.headers };
	} finally {
		clearTimeout(timer);
	}
}

async function discoverProtectedResourceMetadata(serverUrl: string): Promise<{ metadata: ProtectedResourceMetadata; challengeScope?: string }> {
	const target = new URL(serverUrl);
	const candidates: string[] = [];
	if (target.pathname && target.pathname !== "/") {
		candidates.push(`${target.origin}/.well-known/oauth-protected-resource${target.pathname}`);
	}
	candidates.push(`${target.origin}/.well-known/oauth-protected-resource`);

	for (const candidate of candidates) {
		try {
			const res = await fetchJson(candidate, { headers: { Accept: "application/json" } });
			if (res.ok && res.json && typeof res.json === "object" && !Array.isArray(res.json)) {
				return { metadata: res.json as ProtectedResourceMetadata };
			}
		} catch {
			// Try next candidate.
		}
	}

	let challengeScope: string | undefined;
	for (const method of ["GET", "POST"] as const) {
		try {
			const init: RequestInit = method === "GET"
				? { method: "GET", headers: { Accept: "application/json, text/event-stream" } }
				: {
					method: "POST",
					headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-03-26",
							capabilities: {},
							clientInfo: { name: "LearnHarness Red", version: "0.8.0" },
						},
					}),
				};
			const probe = await fetch(serverUrl, init);
			const parsedChallenge = parseWwwAuthenticate(probe.headers.get("www-authenticate"));
			if (parsedChallenge.scope) challengeScope = parsedChallenge.scope;
			await probe.body?.cancel().catch(() => undefined);
			if (parsedChallenge.resourceMetadataUrl) {
				const prmUrl = validateOptionalEndpointString(parsedChallenge.resourceMetadataUrl);
				if (prmUrl) {
					const prmRes = await fetchJson(prmUrl, { headers: { Accept: "application/json" } });
					if (prmRes.ok && prmRes.json && typeof prmRes.json === "object" && !Array.isArray(prmRes.json)) {
						return { metadata: prmRes.json as ProtectedResourceMetadata, challengeScope };
					}
				}
			}
			if (probe.status === 401) break;
		} catch {
			// Fall through to authorization-server fallback on server origin.
		}
	}

	return {
		metadata: {
			resource: serverUrl,
			authorization_servers: [target.origin],
		},
		challengeScope,
	};
}

async function discoverAuthorizationServerMetadata(authServerUrl: string): Promise<AuthorizationServerMetadata> {
	const issuer = new URL(validateEndpointString(authServerUrl, "authorization server URL"));
	const pathSuffix = issuer.pathname && issuer.pathname !== "/" ? issuer.pathname.replace(/\/+$/, "") : "";
	const candidates: string[] = [];
	if (pathSuffix) {
		candidates.push(`${issuer.origin}/.well-known/oauth-authorization-server${pathSuffix}`);
		candidates.push(`${issuer.origin}/.well-known/openid-configuration${pathSuffix}`);
		candidates.push(`${issuer.origin}${pathSuffix}/.well-known/openid-configuration`);
	}
	candidates.push(`${issuer.origin}/.well-known/oauth-authorization-server`);
	candidates.push(`${issuer.origin}/.well-known/openid-configuration`);

	for (const candidate of candidates) {
		try {
			const res = await fetchJson(candidate, { headers: { Accept: "application/json" } });
			if (res.ok && res.json && typeof res.json === "object" && !Array.isArray(res.json)) {
				const data = res.json as Record<string, unknown>;
				if (typeof data.authorization_endpoint === "string" && typeof data.token_endpoint === "string") {
					return {
						issuer: typeof data.issuer === "string" ? data.issuer : undefined,
						authorization_endpoint: validateEndpointString(data.authorization_endpoint, "authorization_endpoint"),
						token_endpoint: validateEndpointString(data.token_endpoint, "token_endpoint"),
						registration_endpoint: validateOptionalEndpointString(data.registration_endpoint),
						revocation_endpoint: validateOptionalEndpointString(data.revocation_endpoint),
						scopes_supported: Array.isArray(data.scopes_supported)
							? data.scopes_supported.filter((s): s is string => typeof s === "string" && s.length > 0)
							: undefined,
					};
				}
			}
		} catch (error) {
			if (error instanceof WisprFlowAuthError) throw error;
		}
	}
	throw new WisprFlowAuthError("Could not discover OAuth authorization server metadata for Wispr Flow.");
}

async function registerDynamicClient(
	registrationEndpoint: string,
	redirectUri: string,
): Promise<{ clientId: string; clientSecret?: string }> {
	const res = await fetchJson(registrationEndpoint, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		body: JSON.stringify({
			client_name: "LearnHarness Red",
			redirect_uris: [redirectUri],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		}),
	});
	if (!res.ok || !res.json || typeof res.json !== "object" || Array.isArray(res.json)) {
		throw new WisprFlowAuthError(`Dynamic client registration failed (${res.status}).`);
	}
	const body = res.json as Record<string, unknown>;
	if (typeof body.client_id !== "string" || !body.client_id) {
		throw new WisprFlowAuthError("Dynamic client registration did not return a client_id.");
	}
	return {
		clientId: body.client_id,
		...(typeof body.client_secret === "string" && body.client_secret ? { clientSecret: body.client_secret } : {}),
	};
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function callbackHtml(title: string, message: string, ok: boolean): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; padding: 3rem 1.5rem; background: #0f1115; color: #f4f4f5; display: flex; justify-content: center; }
  main { max-width: 32rem; width: 100%; background: #181b22; border: 1px solid ${ok ? "#2e5c3e" : "#6b2929"}; border-radius: 12px; padding: 1.5rem 1.75rem; }
  h1 { font-size: 1.125rem; margin: 0 0 0.5rem; }
  p { margin: 0; line-height: 1.5; color: #c4c7d0; }
</style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

function safeStateMatch(supplied: string | null, expected: string): boolean {
	if (!supplied) return false;
	const a = Buffer.from(supplied, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

interface TokenEndpointResponse {
	access_token: string;
	refresh_token?: string;
	expires_in?: number;
	scope?: string;
}

async function exchangeToken(params: {
	tokenEndpoint: string;
	body: URLSearchParams;
}): Promise<TokenEndpointResponse> {
	const res = await fetchJson(params.tokenEndpoint, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: params.body.toString(),
	});
	const jsonObj = res.json && typeof res.json === "object" && !Array.isArray(res.json)
		? res.json as Record<string, unknown>
		: null;
	if (!res.ok) {
		const oauthError = typeof jsonObj?.error === "string" ? jsonObj.error : "";
		const desc = typeof jsonObj?.error_description === "string" ? jsonObj.error_description : res.text;
		if (oauthError === "invalid_grant" || /\binvalid_grant\b/i.test(res.text)) {
			throw new WisprFlowAuthError(
				"Wispr Flow authorization expired or was revoked. Please reconnect in Settings -> Integrations.",
				"invalid_grant",
			);
		}
		throw new WisprFlowAuthError(`Wispr Flow token exchange failed (${res.status}): ${desc || oauthError || "unknown error"}`);
	}
	if (!jsonObj || typeof jsonObj.access_token !== "string" || !jsonObj.access_token) {
		throw new WisprFlowAuthError("Wispr Flow token endpoint did not return an access_token.");
	}
	return {
		access_token: jsonObj.access_token,
		...(typeof jsonObj.refresh_token === "string" && jsonObj.refresh_token ? { refresh_token: jsonObj.refresh_token } : {}),
		...(typeof jsonObj.expires_in === "number" && Number.isFinite(jsonObj.expires_in) ? { expires_in: jsonObj.expires_in } : {}),
		...(typeof jsonObj.scope === "string" && jsonObj.scope ? { scope: jsonObj.scope } : {}),
	};
}

export async function getWisprFlowStatus(): Promise<WisprFlowStatus> {
	const rt = authRuntime();
	let creds: StoredWisprFlowCredentials | null = null;
	let readError: string | null = null;
	try {
		creds = readCredentials();
	} catch (error) {
		readError = error instanceof Error ? error.message : String(error);
	}

	const serverUrl = creds?.serverUrl ?? rt.pending?.serverUrl ?? DEFAULT_WISPR_FLOW_MCP_URL;
	const tools = sanitizeTools(rt.cachedTools ?? creds?.tools);
	const expiresAt = typeof creds?.expiresAt === "number" && Number.isFinite(creds.expiresAt)
		? new Date(creds.expiresAt).toISOString()
		: null;

	return {
		connected: Boolean(creds?.accessToken),
		connecting: Boolean(rt.pending),
		serverUrl,
		expiresAt,
		hasRefreshToken: Boolean(creds?.refreshToken),
		tools,
		lastCheckedAt: rt.lastCheckedAt ?? creds?.lastCheckedAt ?? null,
		error: readError ?? rt.lastError,
	};
}

export async function startWisprFlowConnect(serverUrl?: string): Promise<{ authorizationUrl: string; status: WisprFlowStatus }> {
	const rt = authRuntime();
	closePendingSession(rt.pending);
	rt.lastError = null;

	const normalizedServerUrl = validateServerUrl(serverUrl);
	const { metadata: prm, challengeScope } = await discoverProtectedResourceMetadata(normalizedServerUrl);
	const authServers = Array.isArray(prm.authorization_servers) && prm.authorization_servers.length > 0
		? prm.authorization_servers
		: [new URL(normalizedServerUrl).origin];

	let asMeta: AuthorizationServerMetadata | null = null;
	let discoveryError: unknown = null;
	for (const candidateIssuer of authServers) {
		try {
			asMeta = await discoverAuthorizationServerMetadata(candidateIssuer);
			break;
		} catch (error) {
			discoveryError = error;
		}
	}
	if (!asMeta) {
		throw discoveryError instanceof Error
			? discoveryError
			: new WisprFlowAuthError("Could not discover Wispr Flow OAuth metadata.");
	}
	if (!asMeta.registration_endpoint) {
		throw new WisprFlowAuthError("Wispr Flow OAuth server does not advertise a dynamic client registration endpoint.");
	}

	const state = randomBytes(24).toString("base64url");
	const codeVerifier = randomBytes(32).toString("base64url");
	const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

	let sessionRef: PendingOAuthSession | null = null;
	const server = http.createServer(async (req, res) => {
		const session = sessionRef;
		if (!session) {
			res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Initializing");
			return;
		}
		const reqUrl = new URL(req.url ?? "/", session.redirectUri);
		if (req.method !== "GET" || reqUrl.pathname !== "/oauth/callback") {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Not found");
			return;
		}
		if (session.consumed) {
			res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
				.end(callbackHtml("Wispr Flow Authorization Expired", "This authorization callback has already been used. Start a new connection in LearnHarness Red.", false));
			return;
		}
		const suppliedState = reqUrl.searchParams.get("state");
		if (!safeStateMatch(suppliedState, session.state)) {
			res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
				.end(callbackHtml("Wispr Flow Authorization Failed", "Invalid OAuth state parameter. Return to LearnHarness Red and try again.", false));
			return;
		}
		session.consumed = true;
		clearTimeout(session.timeout);

		const oauthError = reqUrl.searchParams.get("error");
		if (oauthError) {
			const desc = reqUrl.searchParams.get("error_description") ?? oauthError;
			rt.lastError = `Wispr Flow connection cancelled or denied: ${desc}`;
			const html = callbackHtml("Wispr Flow Authorization Cancelled", desc, false);
			res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			res.end(html, () => closePendingSession(session));
			return;
		}

		const code = reqUrl.searchParams.get("code");
		if (!code) {
			rt.lastError = "Wispr Flow callback did not include an authorization code.";
			const html = callbackHtml("Wispr Flow Authorization Failed", "Missing authorization code.", false);
			res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			res.end(html, () => closePendingSession(session));
			return;
		}

		try {
			const tokenBody = new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: session.redirectUri,
				client_id: session.clientId,
				code_verifier: session.codeVerifier,
				resource: session.serverUrl,
			});
			if (session.clientSecret) {
				tokenBody.set("client_secret", session.clientSecret);
			}
			const tokenRes = await exchangeToken({
				tokenEndpoint: session.tokenEndpoint,
				body: tokenBody,
			});
			const expiresAt = typeof tokenRes.expires_in === "number"
				? Date.now() + tokenRes.expires_in * 1000
				: undefined;
			const record: StoredWisprFlowCredentials = {
				version: 1,
				serverUrl: session.serverUrl,
				accessToken: tokenRes.access_token,
				...(tokenRes.refresh_token ? { refreshToken: tokenRes.refresh_token } : {}),
				...(expiresAt !== undefined ? { expiresAt } : {}),
				clientId: session.clientId,
				...(session.clientSecret ? { clientSecret: session.clientSecret } : {}),
				tokenEndpoint: session.tokenEndpoint,
				...(session.revocationEndpoint ? { revocationEndpoint: session.revocationEndpoint } : {}),
				scope: tokenRes.scope ?? session.scope,
				tools: rt.cachedTools ?? [],
				lastCheckedAt: rt.lastCheckedAt,
				updatedAt: new Date().toISOString(),
			};
			writeCredentials(record);
			rt.lastError = null;
			const html = callbackHtml(
				"Connected to Wispr Flow",
				"Connected to Wispr Flow — you can close this tab and return to LearnHarness Red.",
				true,
			);
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			res.end(html, () => closePendingSession(session));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			rt.lastError = message;
			const html = callbackHtml("Wispr Flow Authorization Failed", message, false);
			res.writeHead(500, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
			res.end(html, () => closePendingSession(session));
		}
	});

	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error) => {
			server.off("listening", onListening);
			reject(err);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(0, "127.0.0.1");
	});

	const addr = server.address();
	if (!addr || typeof addr === "string") {
		server.close();
		throw new WisprFlowAuthError("Failed to bind OAuth loopback callback server.");
	}
	const redirectUri = `http://127.0.0.1:${addr.port}/oauth/callback`;

	let clientReg: { clientId: string; clientSecret?: string };
	try {
		clientReg = await registerDynamicClient(asMeta.registration_endpoint, redirectUri);
	} catch (error) {
		server.close();
		server.closeAllConnections?.();
		throw error;
	}

	const metadataScopes = prm.scopes_supported?.length
		? prm.scopes_supported.join(" ")
		: asMeta.scopes_supported?.length
			? asMeta.scopes_supported.join(" ")
			: challengeScope;
	const scope = metadataScopes?.trim() ? metadataScopes.trim() : "openid offline_access";

	const timeout = setTimeout(() => {
		rt.lastError = "Wispr Flow authorization timed out after 5 minutes.";
		closePendingSession(sessionRef);
	}, CALLBACK_TIMEOUT_MS);
	timeout.unref?.();

	sessionRef = {
		serverUrl: normalizedServerUrl,
		state,
		codeVerifier,
		redirectUri,
		clientId: clientReg.clientId,
		...(clientReg.clientSecret ? { clientSecret: clientReg.clientSecret } : {}),
		tokenEndpoint: asMeta.token_endpoint,
		...(asMeta.revocation_endpoint ? { revocationEndpoint: asMeta.revocation_endpoint } : {}),
		scope,
		consumed: false,
		server,
		timeout,
	};
	rt.pending = sessionRef;

	const authUrl = new URL(asMeta.authorization_endpoint);
	authUrl.searchParams.set("response_type", "code");
	authUrl.searchParams.set("client_id", clientReg.clientId);
	authUrl.searchParams.set("redirect_uri", redirectUri);
	authUrl.searchParams.set("scope", scope);
	authUrl.searchParams.set("code_challenge", codeChallenge);
	authUrl.searchParams.set("code_challenge_method", "S256");
	authUrl.searchParams.set("state", state);
	authUrl.searchParams.set("resource", normalizedServerUrl);

	return {
		authorizationUrl: authUrl.toString(),
		status: await getWisprFlowStatus(),
	};
}

export async function disconnectWisprFlow(): Promise<WisprFlowStatus> {
	const rt = authRuntime();
	closePendingSession(rt.pending);

	let creds: StoredWisprFlowCredentials | null = null;
	try {
		creds = readCredentials();
	} catch {
		creds = null;
	}

	if (creds?.revocationEndpoint) {
		const tokenToRevoke = creds.refreshToken ?? creds.accessToken;
		const body = new URLSearchParams({
			token: tokenToRevoke,
			client_id: creds.clientId,
		});
		if (creds.refreshToken) body.set("token_type_hint", "refresh_token");
		if (creds.clientSecret) body.set("client_secret", creds.clientSecret);
		try {
			await fetchJson(creds.revocationEndpoint, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: body.toString(),
			});
		} catch {
			// Best-effort revocation.
		}
	}

	deleteCredentialsFile();
	rt.lastError = null;
	rt.lastCheckedAt = null;
	rt.cachedTools = null;
	return getWisprFlowStatus();
}

async function performRefreshLocked(forceRefresh: boolean): Promise<{ accessToken: string; serverUrl: string }> {
	const rt = authRuntime();
	const creds = readCredentials();
	if (!creds) {
		throw new WisprFlowAuthError("Not connected to Wispr Flow. Connect in Settings -> Integrations.");
	}

	const needsRefresh = forceRefresh
		|| (typeof creds.expiresAt === "number" && creds.expiresAt <= Date.now() + REFRESH_LEEWAY_MS);

	if (!needsRefresh) {
		return { accessToken: creds.accessToken, serverUrl: creds.serverUrl };
	}

	if (!creds.refreshToken) {
		if (!forceRefresh && typeof creds.expiresAt === "number" && creds.expiresAt > Date.now()) {
			return { accessToken: creds.accessToken, serverUrl: creds.serverUrl };
		}
		deleteCredentialsFile();
		const message = "Wispr Flow session expired and cannot be refreshed. Please reconnect in Settings -> Integrations.";
		rt.lastError = message;
		throw new WisprFlowAuthError(message, "invalid_grant");
	}

	const refreshBody = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: creds.refreshToken,
		client_id: creds.clientId,
		resource: creds.serverUrl,
	});
	if (creds.clientSecret) {
		refreshBody.set("client_secret", creds.clientSecret);
	}

	try {
		const tokenRes = await exchangeToken({
			tokenEndpoint: creds.tokenEndpoint,
			body: refreshBody,
		});
		const nextExpiresAt = typeof tokenRes.expires_in === "number"
			? Date.now() + tokenRes.expires_in * 1000
			: undefined;
		const updated: StoredWisprFlowCredentials = {
			...creds,
			accessToken: tokenRes.access_token,
			refreshToken: tokenRes.refresh_token ?? creds.refreshToken,
			...(nextExpiresAt !== undefined ? { expiresAt: nextExpiresAt } : {}),
			...(tokenRes.scope ? { scope: tokenRes.scope } : {}),
			updatedAt: new Date().toISOString(),
		};
		writeCredentials(updated);
		rt.lastError = null;
		return { accessToken: updated.accessToken, serverUrl: updated.serverUrl };
	} catch (error) {
		if (error instanceof WisprFlowAuthError && error.code === "invalid_grant") {
			deleteCredentialsFile();
			rt.cachedTools = null;
			rt.lastError = error.message;
		}
		throw error;
	}
}

export async function getWisprFlowAccessToken(forceRefresh = false): Promise<{ accessToken: string; serverUrl: string }> {
	const rt = authRuntime();
	if (!forceRefresh) {
		const creds = readCredentials();
		if (!creds) {
			throw new WisprFlowAuthError("Not connected to Wispr Flow. Connect in Settings -> Integrations.");
		}
		if (typeof creds.expiresAt !== "number" || creds.expiresAt > Date.now() + REFRESH_LEEWAY_MS) {
			return { accessToken: creds.accessToken, serverUrl: creds.serverUrl };
		}
	}

	if (rt.refreshPromise) {
		return rt.refreshPromise;
	}

	const run = performRefreshLocked(forceRefresh).finally(() => {
		if (rt.refreshPromise === run) {
			rt.refreshPromise = null;
		}
	});
	rt.refreshPromise = run;
	return run;
}

export function updateWisprFlowCachedTools(tools: WisprToolInfo[]): void {
	const rt = authRuntime();
	const sanitized = sanitizeTools(tools);
	const checkedAt = new Date().toISOString();
	rt.cachedTools = sanitized;
	rt.lastCheckedAt = checkedAt;
	rt.lastError = null;
	try {
		const creds = readCredentials();
		if (creds) {
			writeCredentials({
				...creds,
				tools: sanitized,
				lastCheckedAt: checkedAt,
				updatedAt: new Date().toISOString(),
			});
		}
	} catch {
		// Do not fail MCP operations if cached tool persistence fails.
	}
}

export function recordWisprFlowError(message: string | null): void {
	authRuntime().lastError = message;
}
