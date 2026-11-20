import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto, { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { ANTIGRAVITY_DIR } from "../../../config.ts";
import {
	AcpRequestError,
	antigravityArgs,
	antigravityLoginEnv,
	catalogFromSession,
	defaultSpawnAcp,
	newSessionParams,
	startAcp,
	tierFromMeta,
	variantModelId,
	type AcpConnection,
	type AcpNewSessionResult,
	type SpawnAcp,
} from "../../agent/antigravity/acp-client.ts";
import {
	acquireAntigravityBinary,
	isAntigravityTempDirActive,
	killAntigravityAccountProcesses,
	setAntigravityCatalog,
	trackAntigravityTempDir,
	type AntigravityFailoverInput,
	type AntigravityFailoverResult,
	type AntigravityLaunchCheck,
} from "../../agent/antigravity/runtime-source.ts";
import { ANTIGRAVITY_UNAVAILABLE, formatResetTime } from "../../agent/antigravity/stream.ts";
import {
	ANTIGRAVITY_THINKING_SUFFIXES,
	type AntigravityAccountOperation,
	type AntigravityAccountStatus,
	type AntigravityCatalog,
} from "../../core/contracts/antigravity.ts";
import { writeFileAtomicSync } from "../../store/atomic-write.ts";
import { currentRuntime } from "./installation.ts";

export const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";
const MAX_AUTH_URL_LENGTH = 16_384;
const DEFAULT_SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_STARTUP_HINT_MS = 90_000;
const DEFAULT_NETWORK_HINT_MS = 30_000;

const STARTUP_HINT_MESSAGE = "Antigravity has not started after 90 seconds. Its runtime may be stuck starting on this machine.";
const NETWORK_HINT_MESSAGE = "Antigravity has not reached Google after 30 seconds. Check this machine's network connection. Broken IPv6 is a common cause.";

export class AntigravityAccountError extends Error {
	constructor(message: string, readonly status: number = 409) {
		super(message);
	}
}

export interface StoredAntigravityAccount {
	id: string;
	name: string;
	createdAt: number;
	pausedUntil?: number;
	tier?: string | null;
	signedInAt?: number;
}

export interface StoredAccountsFile {
	version: 1;
	activeId: string | null;
	accounts: StoredAntigravityAccount[];
}

export interface AntigravityAuthorizationUrl {
	authorizationUrl: string;
	redirectUri: string;
	state: string;
}

export function parseAntigravityAuthorizationUrl(rawUrl: string): AntigravityAuthorizationUrl | null {
	if (rawUrl.length > MAX_AUTH_URL_LENGTH || /\s/.test(rawUrl)) return null;
	const url = URL.parse(rawUrl);
	if (!url) return null;
	const state = url.searchParams.get("state");
	const redirectUri = url.searchParams.get("redirect_uri");
	if (
		url.origin !== "https://accounts.google.com"
		|| url.pathname !== "/o/oauth2/auth"
		|| url.username !== ""
		|| url.password !== ""
		|| url.hash !== ""
		|| url.searchParams.getAll("state").length !== 1
		|| url.searchParams.getAll("redirect_uri").length !== 1
		|| url.searchParams.getAll("response_type").length !== 1
		|| url.searchParams.get("response_type") !== "code"
		|| state === null
		|| state.length === 0
		|| state.length > 512
		|| /\s/.test(state)
		|| redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI
	) {
		return null;
	}
	return { authorizationUrl: rawUrl, redirectUri, state };
}

export function antigravityLoginResponse(pending: AntigravityAuthorizationUrl, response: string): string | undefined {
	const value = response.trim();
	if (/^[\w./~-]{1,2048}$/.test(value)) return value;
	if (value.length > MAX_AUTH_URL_LENGTH || /\s/.test(value)) return undefined;
	const url = URL.parse(value);
	if (
		url === null
		|| `${url.origin}${url.pathname}` !== pending.redirectUri
		|| url.username !== ""
		|| url.password !== ""
		|| url.searchParams.getAll("state").length !== 1
		|| url.searchParams.get("state") !== pending.state
		|| url.searchParams.getAll("code").length !== 1
		|| !url.searchParams.get("code")
	) {
		return undefined;
	}
	return value;
}

export function isAntigravityAuthError(error: unknown): boolean {
	if (!(error instanceof AcpRequestError)) return false;
	return error.code === -32000 || error.code === 401
		|| (error.code === -32603 && (
			error.message.startsWith("No browser is available here")
			|| /\b(?:authenticat\w*|unauthenticated|unauthorized|authoriz\w* required|sign[ -]?in|log[ -]?in|not logged in|no browser is available|401)\b/i.test(error.message)
		));
}

function lstatSafe(target: string): fs.Stats | undefined {
	return fs.lstatSync(/* turbopackIgnore: true */ target, { throwIfNoEntry: false });
}

function readRecord(file: string): unknown {
	try { return JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ file, "utf8")); }
	catch { return null; }
}

export function parseAntigravityCatalogRecord(raw: unknown): AntigravityCatalog | null {
	const catalog = raw as AntigravityCatalog | null;
	if (!catalog || !Array.isArray(catalog.models) || !Number.isFinite(catalog.updatedAt)
		|| (catalog.contextWindow !== null && (!Number.isSafeInteger(catalog.contextWindow) || catalog.contextWindow <= 0))
		|| !catalog.models.every((model) => model && typeof model.id === "string" && model.id
			&& typeof model.name === "string" && Array.isArray(model.thinkingLevels)
			&& model.thinkingLevels.every((level) => ANTIGRAVITY_THINKING_SUFFIXES.includes(level)))) return null;
	return {
		models: catalog.models.map(({ id, name, thinkingLevels, contextWindow }) => ({
			id, name, thinkingLevels,
			...(typeof contextWindow === "number" && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
		})),
		contextWindow: catalog.contextWindow,
		updatedAt: catalog.updatedAt,
	};
}

function withTimeout<T>(promise: Promise<T>, timeout: number, error: string, status = 409): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new AntigravityAccountError(error, status)), timeout);
	});
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

interface SignInFlow {
	expiresAt: number;
	authorizationUrl?: string;
	awaitingCode: boolean;
	hint?: string;
	pending?: AntigravityAuthorizationUrl;
	codeSubmitted: boolean;
	cancelled: boolean;
	timedOut: boolean;
	linkInvalid: boolean;
	loginChild?: ChildProcessWithoutNullStreams;
	acpConnection?: AcpConnection;
	done: Promise<void>;
	submitCode?: (validatedCode: string) => void;
}

export interface AntigravityAccountsOptions {
	directory?: string;
	getRuntime?: () => { version: string; binary: string } | null;
	spawnAcp?: SpawnAcp;
	spawnLogin?: (binary: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
	signInTimeoutMs?: number;
	startupHintMs?: number;
	networkHintMs?: number;
	now?: () => number;
	onCatalogChange?: (catalog: AntigravityCatalog) => void;
}

const EMPTY_CATALOG: AntigravityCatalog = { models: [], contextWindow: null, updatedAt: 0 };

export function createAntigravityAccountManager({
	directory = ANTIGRAVITY_DIR,
	getRuntime = currentRuntime,
	spawnAcp = defaultSpawnAcp,
	spawnLogin = (binary, args, options) => spawn(binary, args, { cwd: options.cwd, env: options.env, stdio: "pipe", windowsHide: true }),
	signInTimeoutMs = DEFAULT_SIGN_IN_TIMEOUT_MS,
	startupHintMs = DEFAULT_STARTUP_HINT_MS,
	networkHintMs = DEFAULT_NETWORK_HINT_MS,
	now = Date.now,
	onCatalogChange = setAntigravityCatalog,
}: AntigravityAccountsOptions = {}) {
	const accountsFile = path.join(/* turbopackIgnore: true */ directory, "accounts.json");
	const accountsRoot = path.join(/* turbopackIgnore: true */ directory, "accounts");
	const tmpRoot = path.join(/* turbopackIgnore: true */ directory, "tmp");

	const accountOps = new Map<string, AntigravityAccountOperation>();
	const signInFlows = new Map<string, SignInFlow>();
	const accountErrors = new Map<string, string>();
	let initialized = false;

	function accountHash(id: string): string {
		return createHash("sha256").update(id).digest("hex");
	}

	function accountDir(id: string): string {
		return path.join(/* turbopackIgnore: true */ accountsRoot, accountHash(id));
	}

	function acpDir(id: string): string {
		return path.join(/* turbopackIgnore: true */ accountDir(id), "antigravity-acp");
	}

	function tokenFile(id: string): string {
		return path.join(/* turbopackIgnore: true */ acpDir(id), "antigravity-oauth-token");
	}

	function settingsFile(id: string): string {
		return path.join(/* turbopackIgnore: true */ acpDir(id), "settings.json");
	}

	function catalogFile(id: string): string {
		return path.join(/* turbopackIgnore: true */ accountDir(id), "models.json");
	}

	function tempRoot(id: string): string {
		return path.join(/* turbopackIgnore: true */ tmpRoot, accountHash(id).slice(0, 12));
	}

	function assertRealDirChain(segments: string[]): void {
		let current = directory;
		const rootStat = lstatSafe(current);
		if (rootStat && !rootStat.isDirectory()) {
			throw new AntigravityAccountError("Antigravity directory is invalid (expected a regular directory).");
		}
		for (const segment of segments) {
			current = path.join(/* turbopackIgnore: true */ current, segment);
			const st = lstatSafe(current);
			if (st && !st.isDirectory()) {
				throw new AntigravityAccountError("Antigravity account path contains a symlink or non-directory.");
			}
		}
	}

	function ensureRealDir(dir: string, mode = 0o700): void {
		const st = lstatSafe(dir);
		if (st) {
			if (!st.isDirectory()) throw new AntigravityAccountError("Antigravity account path contains a symlink or non-directory.");
			fs.chmodSync(/* turbopackIgnore: true */ dir, mode);
		} else {
			fs.mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true, mode });
			fs.chmodSync(/* turbopackIgnore: true */ dir, mode);
		}
	}

	function prepareAccountProfile(id: string): string {
		const hash = accountHash(id);
		assertRealDirChain(["accounts", hash, "antigravity-acp"]);
		ensureRealDir(directory, 0o700);
		ensureRealDir(accountsRoot, 0o700);
		const profile = accountDir(id);
		ensureRealDir(profile, 0o700);
		const acp = acpDir(id);
		ensureRealDir(acp, 0o700);
		writeFileAtomicSync(settingsFile(id), '{"auth":{"type":"oauth-personal"}}\n', { mode: 0o600 });
		return profile;
	}

	function createRunTempDir(id: string): { tempDir: string; cleanup: () => void } {
		assertRealDirChain(["tmp", accountHash(id).slice(0, 12)]);
		ensureRealDir(directory, 0o700);
		ensureRealDir(tmpRoot, 0o700);
		const root = tempRoot(id);
		ensureRealDir(root, 0o700);
		const tempDir = fs.mkdtempSync(path.join(/* turbopackIgnore: true */ root, "run-"));
		const untrack = trackAntigravityTempDir(tempDir);
		return {
			tempDir,
			cleanup: () => {
				try { fs.rmSync(tempDir, { recursive: true, force: true }); }
				finally { untrack(); }
			},
		};
	}

	function sweepStaleTempDirs(): void {
		const tmpStat = lstatSafe(tmpRoot);
		if (!tmpStat || !tmpStat.isDirectory()) return;
		let hashEntries: fs.Dirent[];
		try { hashEntries = fs.readdirSync(/* turbopackIgnore: true */ tmpRoot, { withFileTypes: true }); }
		catch { return; }
		for (const hashEntry of hashEntries) {
			if (hashEntry.isSymbolicLink() || !hashEntry.isDirectory()) continue;
			const hashPath = path.join(/* turbopackIgnore: true */ tmpRoot, hashEntry.name);
			let runEntries: fs.Dirent[];
			try { runEntries = fs.readdirSync(/* turbopackIgnore: true */ hashPath, { withFileTypes: true }); }
			catch { continue; }
			for (const runEntry of runEntries) {
				if (!runEntry.name.startsWith("run-") || runEntry.isSymbolicLink() || !runEntry.isDirectory()) continue;
				const runPath = path.join(/* turbopackIgnore: true */ hashPath, runEntry.name);
				if (isAntigravityTempDirActive(runPath)) continue;
				try { fs.rmSync(runPath, { recursive: true, force: true }); } catch { /* best-effort */ }
			}
		}
	}

	function writeAccountsStore(store: StoredAccountsFile): void {
		assertRealDirChain([]);
		ensureRealDir(directory, 0o700);
		writeFileAtomicSync(accountsFile, JSON.stringify(store), { mode: 0o600 });
	}

	function migrateIfNeeded(): void {
		if (lstatSafe(accountsFile)) return;
		const oldProfile = path.join(/* turbopackIgnore: true */ directory, "profile");
		const oldProfileStat = lstatSafe(oldProfile);
		if (!oldProfileStat || !oldProfileStat.isDirectory()) return;
		assertRealDirChain([]);
		ensureRealDir(directory, 0o700);
		ensureRealDir(accountsRoot, 0o700);

		const id = crypto.randomUUID();
		const target = accountDir(id);
		fs.renameSync(/* turbopackIgnore: true */ oldProfile, target);
		fs.chmodSync(/* turbopackIgnore: true */ target, 0o700);
		const acp = acpDir(id);
		if (lstatSafe(acp)?.isDirectory()) fs.chmodSync(/* turbopackIgnore: true */ acp, 0o700);

		const oldModels = path.join(/* turbopackIgnore: true */ directory, "models.json");
		if (lstatSafe(oldModels)?.isFile()) {
			fs.renameSync(/* turbopackIgnore: true */ oldModels, catalogFile(id));
		}

		const oldAccountFile = path.join(/* turbopackIgnore: true */ directory, "account.json");
		let tier: string | undefined;
		if (lstatSafe(oldAccountFile)?.isFile()) {
			const oldAccount = readRecord(oldAccountFile) as { tier?: unknown } | null;
			if (typeof oldAccount?.tier === "string" && oldAccount.tier.trim()) tier = oldAccount.tier.trim();
		}
		fs.rmSync(/* turbopackIgnore: true */ oldAccountFile, { force: true });

		writeAccountsStore({
			version: 1,
			activeId: id,
			accounts: [{ id, name: "Account 1", createdAt: now(), ...(tier ? { tier } : {}) }],
		});
	}

	function initialize(): void {
		if (initialized) return;
		initialized = true;
		try { migrateIfNeeded(); } catch (error) { console.error("Antigravity migration failed:", error); }
		sweepStaleTempDirs();
	}

	function readAccountsStore(): StoredAccountsFile {
		initialize();
		const raw = readRecord(accountsFile) as Partial<StoredAccountsFile> | null;
		if (!raw || raw.version !== 1 || !Array.isArray(raw.accounts)) {
			return { version: 1, activeId: null, accounts: [] };
		}
		const accounts: StoredAntigravityAccount[] = [];
		const seen = new Set<string>();
		for (const item of raw.accounts) {
			if (!item || typeof item.id !== "string" || !item.id || seen.has(item.id)
				|| typeof item.name !== "string" || !item.name.trim()
				|| typeof item.createdAt !== "number" || !Number.isFinite(item.createdAt)) continue;
			seen.add(item.id);
			accounts.push({
				id: item.id,
				name: item.name.trim(),
				createdAt: item.createdAt,
				...(typeof item.pausedUntil === "number" && Number.isFinite(item.pausedUntil) ? { pausedUntil: item.pausedUntil } : {}),
				...(typeof item.tier === "string" ? { tier: item.tier } : item.tier === null ? { tier: null } : {}),
				...(typeof item.signedInAt === "number" && Number.isFinite(item.signedInAt) ? { signedInAt: item.signedInAt } : {}),
			});
		}
		const activeId = typeof raw.activeId === "string" && seen.has(raw.activeId)
			? raw.activeId
			: accounts[0]?.id ?? null;
		return { version: 1, activeId, accounts };
	}

	function readTokenStatus(id: string): { signedIn: boolean; email: string | null } {
		try {
			const hash = accountHash(id);
			assertRealDirChain(["accounts", hash, "antigravity-acp"]);
			const dirStat = lstatSafe(acpDir(id));
			if (!dirStat || !dirStat.isDirectory()) return { signedIn: false, email: null };
			const file = tokenFile(id);
			const st = lstatSafe(file);
			if (!st || !st.isFile()) return { signedIn: false, email: null };
			const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
			const fd = fs.openSync(/* turbopackIgnore: true */ file, flags);
			let raw: string;
			try {
				if (!fs.fstatSync(fd).isFile()) return { signedIn: false, email: null };
				raw = fs.readFileSync(fd, "utf8");
			} finally {
				fs.closeSync(fd);
			}
			const parsed = JSON.parse(raw) as { id_token_email?: unknown; token?: { access_token?: unknown } } | null;
			const accessToken = parsed?.token?.access_token;
			if (typeof accessToken !== "string" || accessToken.trim().length === 0) {
				return { signedIn: false, email: null };
			}
			const email = typeof parsed?.id_token_email === "string" && parsed.id_token_email.trim()
				? parsed.id_token_email.trim()
				: null;
			return { signedIn: true, email };
		} catch {
			return { signedIn: false, email: null };
		}
	}

	function deleteTokenFileSafely(id: string): void {
		const hash = accountHash(id);
		assertRealDirChain(["accounts", hash, "antigravity-acp"]);
		const file = tokenFile(id);
		const st = lstatSafe(file);
		if (!st) return;
		if (!st.isFile()) throw new AntigravityAccountError("Refusing to delete symlinked Antigravity token file.");
		fs.unlinkSync(/* turbopackIgnore: true */ file);
	}

	function readAccountCatalog(id: string): AntigravityCatalog | null {
		try {
			const hash = accountHash(id);
			assertRealDirChain(["accounts", hash]);
			const file = catalogFile(id);
			const st = lstatSafe(file);
			if (!st || !st.isFile()) return null;
			return parseAntigravityCatalogRecord(readRecord(file));
		} catch {
			return null;
		}
	}

	function writeAccountCatalog(id: string, catalog: AntigravityCatalog): void {
		prepareAccountProfile(id);
		writeFileAtomicSync(catalogFile(id), JSON.stringify(catalog), { mode: 0o600 });
	}

	function syncActiveCatalog(): AntigravityCatalog {
		const store = readAccountsStore();
		const catalog = store.activeId ? (readAccountCatalog(store.activeId) ?? EMPTY_CATALOG) : EMPTY_CATALOG;
		onCatalogChange(catalog);
		return catalog;
	}

	function activeAccount(): StoredAntigravityAccount | null {
		const store = readAccountsStore();
		return store.activeId ? store.accounts.find((a) => a.id === store.activeId) ?? null : null;
	}

	function activeAccountSignedIn(): boolean {
		const active = activeAccount();
		return active !== null && readTokenStatus(active.id).signedIn;
	}

	function requireAccount(store: StoredAccountsFile, accountId: string): StoredAntigravityAccount {
		const account = store.accounts.find((a) => a.id === accountId);
		if (!account) throw new AntigravityAccountError("Unknown Antigravity account.", 404);
		return account;
	}

	function validateAccountName(name: unknown): string {
		if (typeof name !== "string") throw new AntigravityAccountError("Account name must be 1 to 40 characters.", 400);
		const trimmed = name.trim();
		if (trimmed.length < 1 || trimmed.length > 40) {
			throw new AntigravityAccountError("Account name must be 1 to 40 characters.", 400);
		}
		return trimmed;
	}

	function anyOperationRunning(): boolean {
		return accountOps.size > 0;
	}

	function isAccountBusy(accountId: string): boolean {
		return accountOps.has(accountId);
	}

	function accountStatus(account: StoredAntigravityAccount, activeId: string | null, currentNow: number): AntigravityAccountStatus {
		const flow = signInFlows.get(account.id);
		const operation = accountOps.get(account.id);
		const token = readTokenStatus(account.id);
		const catalog = readAccountCatalog(account.id);
		const error = accountErrors.get(account.id);
		const state = flow
			? "signing-in"
			: token.signedIn
				? "signed-in"
				: error
					? "error"
					: "signed-out";
		const pausedUntil = account.pausedUntil !== undefined && account.pausedUntil > currentNow ? account.pausedUntil : undefined;
		return {
			id: account.id,
			name: account.name,
			email: token.email,
			tier: account.tier ?? null,
			active: account.id === activeId,
			state,
			...(operation ? { operation } : {}),
			...(pausedUntil !== undefined ? { pausedUntil } : {}),
			...(flow ? {
				signIn: {
					...(flow.authorizationUrl ? { authorizationUrl: flow.authorizationUrl } : {}),
					awaitingCode: flow.awaitingCode,
					...(flow.hint ? { hint: flow.hint } : {}),
					expiresAt: flow.expiresAt,
				},
			} : {}),
			models: catalog?.models ?? [],
			modelsUpdatedAt: catalog?.updatedAt || null,
			...(error ? { error } : {}),
		};
	}

	function allAccountStatuses(): { accounts: AntigravityAccountStatus[]; activeAccountId: string | null; models: AntigravityCatalog["models"]; modelsUpdatedAt: number | null } {
		const store = readAccountsStore();
		const currentNow = now();
		const accounts = store.accounts.map((account) => accountStatus(account, store.activeId, currentNow));
		const activeCatalog = store.activeId ? readAccountCatalog(store.activeId) : null;
		return {
			accounts,
			activeAccountId: store.activeId,
			models: activeCatalog?.models ?? [],
			modelsUpdatedAt: activeCatalog?.updatedAt || null,
		};
	}

	function markAccountSignedOut(accountId: string): void {
		try { deleteTokenFileSafely(accountId); } catch { /* symlink or missing */ }
		const store = readAccountsStore();
		const target = store.accounts.find((a) => a.id === accountId);
		if (target) {
			delete target.tier;
			delete target.signedInAt;
			delete target.pausedUntil;
			writeAccountsStore(store);
		}
		if (store.activeId === accountId) syncActiveCatalog();
	}

	async function withAcpForAccount<T>(
		accountId: string,
		use: (connection: AcpConnection, cwd: string) => Promise<T>,
		registerConnection?: (connection: AcpConnection) => void,
	): Promise<T> {
		const runtime = getRuntime();
		if (!runtime) throw new AntigravityAccountError("Install the Antigravity runtime first.", 409);
		const profileDir = prepareAccountProfile(accountId);
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "lh-antigravity-"));
		const { tempDir, cleanup: cleanupTempDir } = createRunTempDir(accountId);
		const release = acquireAntigravityBinary(runtime.binary);
		let child: ChildProcessWithoutNullStreams | undefined;
		let closed: Promise<void> | undefined;
		let connection: AcpConnection | undefined;
		try {
			const spec = { binary: runtime.binary, profileDir, accountId, tempRoot: tempRoot(accountId) };
			const startup = startAcp(spec, cwd, tempDir, (binary, args, options) => {
				const launched = spawnAcp(binary, args, options);
				child = launched;
				closed = new Promise((resolve) => launched.once("close", () => resolve()));
				return launched;
			});
			({ connection } = await withTimeout(startup, 10_000, "The Antigravity runtime took too long to start."));
			registerConnection?.(connection);
			connection.onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } }));
			return await use(connection, cwd);
		} catch (error) {
			if (isAntigravityAuthError(error)) {
				markAccountSignedOut(accountId);
				throw new AntigravityAccountError("Antigravity needs a Google sign-in. Sign in to this account and try again.");
			}
			throw error;
		} finally {
			try {
				if (connection) connection.kill();
				else child?.kill("SIGKILL");
				await closed;
			} finally {
				release();
				cleanupTempDir();
				fs.rmSync(cwd, { recursive: true, force: true });
			}
		}
	}

	async function discoverModels(accountId: string, connection: AcpConnection, cwd: string, fallbackTier: string | null = null): Promise<AntigravityCatalog> {
		let contextWindow: number | null = null;
		let receivedUsage!: () => void;
		const usage = new Promise<void>((resolve) => { receivedUsage = resolve; });
		let sizeWaiter: ((size: number) => void) | undefined;
		let sessionId: string | undefined;
		connection.onNotification((method, params) => {
			if (method !== "session/update") return;
			const notice = params as { sessionId?: string; update?: { sessionUpdate?: string; size?: unknown } } | null;
			if (sessionId && notice?.sessionId && notice.sessionId !== sessionId) return;
			const update = notice?.update;
			if (update?.sessionUpdate !== "usage_update" || typeof update.size !== "number"
				|| !Number.isSafeInteger(update.size) || update.size <= 0) return;
			contextWindow = update.size;
			receivedUsage();
			sizeWaiter?.(update.size);
		});

		const result = await withTimeout(connection.request<AcpNewSessionResult>("session/new", newSessionParams(cwd, [], "")),
			10_000, "Antigravity took too long to list its models.");
		sessionId = result?.sessionId;
		if (!sessionId) throw new AntigravityAccountError("Antigravity did not return a model session.");
		try {
			await withTimeout(usage, 1_000, "No Antigravity usage data yet.").catch(() => undefined);
			const catalog = catalogFromSession(result, contextWindow, now());
			let previous: number | null = contextWindow;
			for (const model of catalog.models) {
				const size = new Promise<number>((resolve) => { sizeWaiter = resolve; });
				try {
					await withTimeout(connection.request("session/set_model", { sessionId, modelId: variantModelId(model, undefined) }),
						5_000, "Antigravity took too long to select a model.");
					previous = await withTimeout(size, 1_500, "No context size change.").catch(() => previous);
					if (previous !== null) model.contextWindow = previous;
				} catch {
					// Selection failed: unknown stays unknown and the catalog-wide report applies.
				} finally {
					sizeWaiter = undefined;
				}
			}
			writeAccountCatalog(accountId, catalog);

			const store = readAccountsStore();
			const target = store.accounts.find((a) => a.id === accountId);
			const tier = tierFromMeta(result) ?? fallbackTier;
			if (target && tier !== null) {
				target.tier = tier;
				writeAccountsStore(store);
			}
			if (store.activeId === accountId) onCatalogChange(catalog);
			return catalog;
		} finally {
			await withTimeout(connection.request("session/close", { sessionId }), 1_000,
				"Antigravity took too long to close its model session.").catch(() => undefined);
		}
	}

	function addAccount(name: unknown): StoredAntigravityAccount {
		const trimmed = validateAccountName(name);
		const store = readAccountsStore();
		const created: StoredAntigravityAccount = {
			id: crypto.randomUUID(),
			name: trimmed,
			createdAt: now(),
		};
		store.accounts.push(created);
		if (store.activeId === null) store.activeId = created.id;
		writeAccountsStore(store);
		syncActiveCatalog();
		return created;
	}

	function renameAccount(accountId: string, name: unknown): void {
		const trimmed = validateAccountName(name);
		const store = readAccountsStore();
		const target = requireAccount(store, accountId);
		target.name = trimmed;
		writeAccountsStore(store);
	}

	function activateAccount(accountId: string): void {
		const store = readAccountsStore();
		requireAccount(store, accountId);
		store.activeId = accountId;
		writeAccountsStore(store);
		syncActiveCatalog();
	}

	async function refreshAccountModels(accountId: string): Promise<AntigravityCatalog> {
		const store = readAccountsStore();
		requireAccount(store, accountId);
		if (accountOps.has(accountId)) throw new AntigravityAccountError("An operation is already in progress for this account.", 409);
		if (!getRuntime()) throw new AntigravityAccountError("Install the Antigravity runtime first.", 409);
		accountOps.set(accountId, "refresh");
		accountErrors.delete(accountId);
		try {
			return await withAcpForAccount(accountId, (connection, cwd) => discoverModels(accountId, connection, cwd));
		} catch (error) {
			const message = error instanceof AntigravityAccountError ? error.message : "Could not refresh the Antigravity models. Try again.";
			accountErrors.set(accountId, message);
			throw error;
		} finally {
			accountOps.delete(accountId);
		}
	}

	async function signOutAccount(accountId: string): Promise<void> {
		const store = readAccountsStore();
		requireAccount(store, accountId);
		if (accountOps.has(accountId)) throw new AntigravityAccountError("An operation is already in progress for this account.", 409);
		accountOps.set(accountId, "sign-out");
		accountErrors.delete(accountId);
		try {
			await killAntigravityAccountProcesses(accountId);
			// Perform ACP logout if runtime is installed and supports it; else delete token file safely.
			let loggedOutViaAcp = false;
			if (getRuntime()) {
				try {
					const runtime = getRuntime()!;
					const profileDir = prepareAccountProfile(accountId);
					const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "lh-antigravity-logout-"));
					const { tempDir, cleanup: cleanupTempDir } = createRunTempDir(accountId);
					const release = acquireAntigravityBinary(runtime.binary);
					let connection: AcpConnection | undefined;
					let closed: Promise<void> | undefined;
					let child: ChildProcessWithoutNullStreams | undefined;
					try {
						const spec = { binary: runtime.binary, profileDir, accountId, tempRoot: tempRoot(accountId) };
						const started = await withTimeout(startAcp(spec, cwd, tempDir, (binary, args, options) => {
							const launched = spawnAcp(binary, args, options);
							child = launched;
							closed = new Promise((resolve) => launched.once("close", () => resolve()));
							return launched;
						}), 10_000, "The Antigravity runtime took too long to start.");
						connection = started.connection;
						if (started.initialize.agentCapabilities?.auth?.logout) {
							await withTimeout(connection.request("logout", {}), 10_000, "Antigravity sign-out timed out.");
							loggedOutViaAcp = true;
						}
					} finally {
						if (connection) connection.kill();
						else child?.kill("SIGKILL");
						await closed;
						release();
						cleanupTempDir();
						fs.rmSync(cwd, { recursive: true, force: true });
					}
				} catch {
					loggedOutViaAcp = false;
				}
			}
			if (!loggedOutViaAcp || readTokenStatus(accountId).signedIn) {
				deleteTokenFileSafely(accountId);
			}
			const updated = readAccountsStore();
			const target = updated.accounts.find((a) => a.id === accountId);
			if (target) {
				delete target.tier;
				delete target.signedInAt;
				delete target.pausedUntil;
				writeAccountsStore(updated);
			}
			if (updated.activeId === accountId) syncActiveCatalog();
		} catch (error) {
			const message = error instanceof AntigravityAccountError ? error.message : "Could not sign out of Antigravity. Try again.";
			accountErrors.set(accountId, message);
			throw error;
		} finally {
			accountOps.delete(accountId);
		}
	}

	async function removeAccount(accountId: string): Promise<void> {
		const store = readAccountsStore();
		const index = store.accounts.findIndex((a) => a.id === accountId);
		if (index < 0) throw new AntigravityAccountError("Unknown Antigravity account.", 404);
		if (accountOps.has(accountId)) throw new AntigravityAccountError("An operation is already in progress for this account.", 409);
		accountOps.set(accountId, "remove");
		try {
			await killAntigravityAccountProcesses(accountId);
			const hash = accountHash(accountId);
			assertRealDirChain(["accounts", hash]);
			const dir = accountDir(accountId);
			if (lstatSafe(dir)) {
				fs.rmSync(/* turbopackIgnore: true */ dir, { recursive: true, force: true });
			}
			const latest = readAccountsStore();
			const removedIdx = latest.accounts.findIndex((a) => a.id === accountId);
			if (removedIdx >= 0) {
				const wasActive = latest.activeId === accountId;
				latest.accounts.splice(removedIdx, 1);
				if (wasActive) {
					latest.activeId = latest.accounts[removedIdx]?.id ?? latest.accounts[0]?.id ?? null;
				}
				writeAccountsStore(latest);
			}
			accountErrors.delete(accountId);
			syncActiveCatalog();
		} finally {
			accountOps.delete(accountId);
		}
	}

	function startSignIn(accountId: string): void {
		const store = readAccountsStore();
		requireAccount(store, accountId);
		if (accountOps.has(accountId)) throw new AntigravityAccountError("An operation is already in progress for this account.", 409);
		const runtime = getRuntime();
		if (!runtime) throw new AntigravityAccountError("Install the Antigravity runtime first.", 409);

		accountOps.set(accountId, "sign-in");
		accountErrors.delete(accountId);

		const expiresAt = now() + signInTimeoutMs;
		const flow: SignInFlow = {
			expiresAt,
			awaitingCode: false,
			codeSubmitted: false,
			cancelled: false,
			timedOut: false,
			linkInvalid: false,
			done: Promise.resolve(),
		};
		signInFlows.set(accountId, flow);

		flow.done = (async () => {
			let loginChild: ChildProcessWithoutNullStreams | undefined;
			let cwd: string | undefined;
			let cleanupTempDir: (() => void) | undefined;
			let releaseBinary: (() => void) | undefined;
			let totalTimer: ReturnType<typeof setTimeout> | undefined;
			let startupTimer: ReturnType<typeof setTimeout> | undefined;
			let networkTimer: ReturnType<typeof setTimeout> | undefined;
			let killEscalation: ReturnType<typeof setTimeout> | undefined;

			const killLoginChild = () => {
				if (!loginChild || loginChild.exitCode !== null || loginChild.signalCode !== null) return;
				loginChild.kill();
				if (!killEscalation) {
					killEscalation = setTimeout(() => {
						if (loginChild && loginChild.exitCode === null && loginChild.signalCode === null) loginChild.kill("SIGKILL");
					}, 1_000);
					killEscalation.unref();
				}
			};

			try {
				await killAntigravityAccountProcesses(accountId);
				if (flow.cancelled) return;

				const currentRt = getRuntime();
				if (!currentRt) throw new AntigravityAccountError("Install the Antigravity runtime first.");
				const profileDir = prepareAccountProfile(accountId);
				cwd = fs.mkdtempSync(path.join(os.tmpdir(), "lh-antigravity-login-"));
				const temp = createRunTempDir(accountId);
				cleanupTempDir = temp.cleanup;
				releaseBinary = acquireAntigravityBinary(currentRt.binary);

				const args = [...antigravityArgs(profileDir), "--login"];
				const env = antigravityLoginEnv(profileDir, temp.tempDir);
				const child = spawnLogin(currentRt.binary, args, { cwd, env });
				loginChild = child;
				flow.loginChild = child;
				child.stdout.setEncoding("utf8");
				child.stderr.setEncoding("utf8");
				child.stderr.resume();
				child.stdin.on("error", () => { /* handled on close */ });

				flow.submitCode = (validatedCode: string) => {
					flow.codeSubmitted = true;
					flow.awaitingCode = false;
					flow.authorizationUrl = undefined;
					try {
						child.stdin.write(`${validatedCode}\n`);
						child.stdin.end();
					} catch { /* process closed; exit check reports error */ }
				};

				const remainingMs = () => Math.max(1, expiresAt - now());
				totalTimer = setTimeout(() => {
					flow.timedOut = true;
					killLoginChild();
					flow.acpConnection?.kill();
				}, remainingMs());
				totalTimer.unref();

				let sawOutput = false;
				startupTimer = setTimeout(() => {
					if (!sawOutput && !flow.pending && !flow.cancelled && !flow.timedOut) {
						flow.hint = STARTUP_HINT_MESSAGE;
					}
				}, startupHintMs);
				startupTimer.unref();

				const rl = createInterface({ input: child.stdout });
				rl.on("line", (rawLine) => {
					if (!sawOutput) {
						sawOutput = true;
						clearTimeout(startupTimer);
						if (flow.hint === STARTUP_HINT_MESSAGE) flow.hint = undefined;
						if (!flow.pending) {
							networkTimer = setTimeout(() => {
								if (!flow.pending && !flow.cancelled && !flow.timedOut) {
									flow.hint = NETWORK_HINT_MESSAGE;
								}
							}, networkHintMs);
							networkTimer.unref();
						}
					}
					const line = rawLine.trim();
					if (!flow.pending && !flow.linkInvalid && line.startsWith("https://accounts.google.com/")) {
						clearTimeout(startupTimer);
						clearTimeout(networkTimer);
						flow.hint = undefined;
						const parsed = parseAntigravityAuthorizationUrl(line);
						if (!parsed) {
							flow.linkInvalid = true;
							killLoginChild();
							return;
						}
						flow.pending = parsed;
						flow.authorizationUrl = parsed.authorizationUrl;
						flow.awaitingCode = true;
					}
				});

				const exitCode = await new Promise<number | null>((resolve, reject) => {
					child.once("error", reject);
					child.once("close", (code) => resolve(code));
				}).finally(() => rl.close());

				clearTimeout(startupTimer);
				clearTimeout(networkTimer);
				clearTimeout(killEscalation);

				if (flow.cancelled) return;
				if (flow.timedOut) throw new AntigravityAccountError("Antigravity sign-in timed out. Try signing in again.");
				if (flow.linkInvalid) throw new AntigravityAccountError("Antigravity returned an invalid Google sign-in link.");
				if (!flow.codeSubmitted || exitCode !== 0) {
					throw new AntigravityAccountError("Antigravity could not finish Google sign-in. Start sign-in again.");
				}

				await withTimeout(withAcpForAccount(accountId, async (connection, acpCwd) => {
					if (flow.cancelled) return;
					const authResult = await withTimeout(
						connection.request("authenticate", { methodId: "oauth-personal" }),
						remainingMs(),
						"Antigravity sign-in timed out. Try signing in again.",
					);
					if (flow.cancelled) return;
					const tier = tierFromMeta(authResult);
					await discoverModels(accountId, connection, acpCwd, tier);
					const updated = readAccountsStore();
					const target = updated.accounts.find((a) => a.id === accountId);
					if (target) {
						if (tier !== null) target.tier = tier;
						target.signedInAt = now();
						delete target.pausedUntil;
						writeAccountsStore(updated);
					}
				}, (conn) => { flow.acpConnection = conn; }), remainingMs(), "Antigravity sign-in timed out. Try signing in again.");

				if (flow.cancelled) return;
				if (!readTokenStatus(accountId).signedIn) {
					throw new AntigravityAccountError("Antigravity could not finish Google sign-in. Start sign-in again.");
				}
			} catch (error) {
				if (!flow.cancelled) {
					const message = error instanceof AntigravityAccountError
						? error.message
						: "Antigravity could not finish Google sign-in. Start sign-in again.";
					accountErrors.set(accountId, message);
				}
			} finally {
				clearTimeout(totalTimer);
				clearTimeout(startupTimer);
				clearTimeout(networkTimer);
				clearTimeout(killEscalation);
				if (loginChild && loginChild.exitCode === null && loginChild.signalCode === null) {
					loginChild.kill("SIGKILL");
				}
				releaseBinary?.();
				cleanupTempDir?.();
				if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
				signInFlows.delete(accountId);
				accountOps.delete(accountId);
			}
		})();
	}

	function submitSignInCode(accountId: string, code: unknown): void {
		const store = readAccountsStore();
		requireAccount(store, accountId);
		const flow = signInFlows.get(accountId);
		if (!flow || flow.cancelled) {
			throw new AntigravityAccountError("No Google sign-in is active for this account.", 409);
		}
		if (now() >= flow.expiresAt) {
			throw new AntigravityAccountError("Google sign-in expired. Start sign-in again.", 409);
		}
		if (!flow.pending || !flow.awaitingCode || flow.codeSubmitted || !flow.submitCode) {
			throw new AntigravityAccountError(
				flow.codeSubmitted
					? "The sign-in code was already submitted. Wait for Google to finish."
					: "Wait for the Google sign-in link before submitting a code.",
				409,
			);
		}
		if (typeof code !== "string") {
			throw new AntigravityAccountError("That doesn't look like an Antigravity sign-in code.", 400);
		}
		const validated = antigravityLoginResponse(flow.pending, code);
		if (validated === undefined) {
			throw new AntigravityAccountError("That doesn't look like an Antigravity sign-in code.", 400);
		}
		flow.submitCode(validated);
	}

	async function cancelSignIn(accountId: string): Promise<void> {
		const store = readAccountsStore();
		requireAccount(store, accountId);
		const flow = signInFlows.get(accountId);
		if (!flow) return;
		flow.cancelled = true;
		flow.authorizationUrl = undefined;
		flow.awaitingCode = false;
		if (flow.loginChild && flow.loginChild.exitCode === null && flow.loginChild.signalCode === null) {
			flow.loginChild.kill();
			const killTimer = setTimeout(() => {
				if (flow.loginChild && flow.loginChild.exitCode === null && flow.loginChild.signalCode === null) {
					flow.loginChild.kill("SIGKILL");
				}
			}, 1_000);
			killTimer.unref();
		}
		flow.acpConnection?.kill();
		await flow.done;
		accountErrors.delete(accountId);
	}

	function resolveLaunch(enabled: boolean): AntigravityLaunchCheck {
		if (!enabled) return { ok: false, reason: "unavailable", message: ANTIGRAVITY_UNAVAILABLE };
		const runtime = getRuntime();
		if (!runtime) return { ok: false, reason: "unavailable", message: ANTIGRAVITY_UNAVAILABLE };
		const active = activeAccount();
		if (!active) return { ok: false, reason: "unavailable", message: ANTIGRAVITY_UNAVAILABLE };
		if (accountOps.has(active.id)) {
			return {
				ok: false,
				reason: "busy",
				message: `Antigravity account ${active.name} is busy signing in/out. Try again in a moment.`,
			};
		}
		if (!readTokenStatus(active.id).signedIn) {
			return { ok: false, reason: "unavailable", message: ANTIGRAVITY_UNAVAILABLE };
		}
		const profileDir = prepareAccountProfile(active.id);
		const catalog = readAccountCatalog(active.id) ?? EMPTY_CATALOG;
		return {
			ok: true,
			info: {
				spec: { binary: runtime.binary, profileDir, accountId: active.id, tempRoot: tempRoot(active.id) },
				accountName: active.name,
				catalog,
			},
		};
	}

	function handleQuotaFailover(input: AntigravityFailoverInput): AntigravityFailoverResult {
		const currentNow = now();
		const store = readAccountsStore();
		const failedIndex = store.accounts.findIndex((a) => a.id === input.accountId);
		const failedName = failedIndex >= 0 ? store.accounts[failedIndex]!.name : input.accountId;

		for (const account of store.accounts) {
			if (account.id === input.accountId) {
				account.pausedUntil = input.pausedUntil;
			} else if (account.pausedUntil !== undefined && account.pausedUntil <= currentNow) {
				delete account.pausedUntil;
			}
		}

		const count = store.accounts.length;
		let chosen: { account: StoredAntigravityAccount; catalog: AntigravityCatalog } | null = null;
		if (failedIndex >= 0 && count > 1) {
			for (let offset = 1; offset < count; offset++) {
				const candidate = store.accounts[(failedIndex + offset) % count]!;
				if (input.triedAccountIds.has(candidate.id)) continue;
				if (accountOps.has(candidate.id)) continue;
				if (candidate.pausedUntil !== undefined && candidate.pausedUntil > currentNow) continue;
				if (!readTokenStatus(candidate.id).signedIn) continue;
				const catalog = readAccountCatalog(candidate.id);
				if (!catalog || !catalog.models.some((m) => m.id === input.modelId)) continue;
				chosen = { account: candidate, catalog };
				break;
			}
		}

		const runtime = chosen ? getRuntime() : null;
		if (chosen && runtime) {
			store.activeId = chosen.account.id;
			writeAccountsStore(store);
			onCatalogChange(chosen.catalog);
			const profileDir = prepareAccountProfile(chosen.account.id);
			return {
				switched: {
					spec: {
						binary: runtime.binary,
						profileDir,
						accountId: chosen.account.id,
						tempRoot: tempRoot(chosen.account.id),
					},
					accountName: chosen.account.name,
					catalog: chosen.catalog,
				},
				previousAccountName: failedName,
				previousPausedUntil: input.pausedUntil,
			};
		}

		writeAccountsStore(store);
		const exhaustedEntries: string[] = [];
		for (const account of store.accounts) {
			if (account.pausedUntil === undefined || account.pausedUntil <= currentNow) continue;
			if (!readTokenStatus(account.id).signedIn) continue;
			const catalog = readAccountCatalog(account.id);
			if (!catalog || !catalog.models.some((m) => m.id === input.modelId)) continue;
			exhaustedEntries.push(`${account.name} resets ${formatResetTime(account.pausedUntil)}`);
		}
		const exhaustedMessage = exhaustedEntries.length > 0
			? `Every Antigravity account is out of quota. ${exhaustedEntries.join("; ")}.`
			: "Every Antigravity account is out of quota.";
		return {
			switched: null,
			previousAccountName: failedName,
			previousPausedUntil: input.pausedUntil,
			exhaustedMessage,
		};
	}

	return {
		initialize,
		readAccountsStore,
		readTokenStatus,
		readAccountCatalog,
		syncActiveCatalog,
		activeAccount,
		activeAccountSignedIn,
		allAccountStatuses,
		anyOperationRunning,
		isAccountBusy,
		accountOps,
		prepareAccountProfile,
		addAccount,
		renameAccount,
		activateAccount,
		refreshAccountModels,
		signOutAccount,
		removeAccount,
		startSignIn,
		submitSignInCode,
		cancelSignIn,
		markAccountSignedOut,
		resolveLaunch,
		handleQuotaFailover,
	};
}

export type AntigravityAccountManager = ReturnType<typeof createAntigravityAccountManager>;

export const antigravityAccounts = createAntigravityAccountManager();
export const {
	addAccount,
	renameAccount,
	activateAccount,
	refreshAccountModels,
	signOutAccount,
	removeAccount,
	startSignIn,
	submitSignInCode,
	cancelSignIn,
	markAccountSignedOut,
} = antigravityAccounts;
