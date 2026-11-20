import type { AntigravityCatalog } from "../../core/contracts/antigravity.ts";
import type { AntigravityLaunchSpec } from "./acp-client.ts";

export interface AntigravityLaunchInfo {
	spec: AntigravityLaunchSpec;
	accountName: string;
	catalog: AntigravityCatalog;
}

export type AntigravityLaunchCheck =
	| { ok: true; info: AntigravityLaunchInfo }
	| { ok: false; reason: "unavailable" | "busy"; message: string };

export interface AntigravityFailoverInput {
	accountId: string;
	modelId: string;
	pausedUntil: number;
	triedAccountIds: ReadonlySet<string>;
}

export interface AntigravityFailoverResult {
	switched: AntigravityLaunchInfo | null;
	previousAccountName: string;
	previousPausedUntil: number;
	exhaustedMessage?: string;
}

/** The server injects runtime/account resolution and the active account's
 * catalog; the agent layer never imports server stores. */
export interface AntigravitySource {
	/** Null when disabled, not installed, unsupported, or active account not signed in. Read per request. */
	launchSpec(): AntigravityLaunchSpec | null;
	/** Detailed launch resolution including busy state, account name, and account catalog. */
	resolveLaunch?(): AntigravityLaunchCheck;
	/** agy rejected a model request for missing/expired sign-in on `accountId`. */
	onSignedOut?(accountId: string): void;
	/** Pause `accountId` until `pausedUntil` and fail over to the next eligible account. */
	onQuotaError?(input: AntigravityFailoverInput): AntigravityFailoverResult;
}

let source: AntigravitySource | undefined;
let catalog: AntigravityCatalog = { models: [], contextWindow: null, updatedAt: 0 };
let revision = 0;

export function configureAntigravitySource(next: AntigravitySource): void { source = next; }

export function antigravityLaunchSpec(): AntigravityLaunchSpec | null { return source?.launchSpec() ?? null; }

export function resolveAntigravityLaunch(): AntigravityLaunchCheck | null {
	return source?.resolveLaunch?.() ?? null;
}

export function reportAntigravitySignedOut(accountId: string): void { source?.onSignedOut?.(accountId); }

export function reportAntigravityQuotaError(input: AntigravityFailoverInput): AntigravityFailoverResult | null {
	return source?.onQuotaError?.(input) ?? null;
}

export function setAntigravityCatalog(next: AntigravityCatalog): void {
	catalog = structuredClone(next);
	revision++;
}

export function antigravityCatalog(): AntigravityCatalog { return catalog; }

/** Bumps on every catalog change so piModels() re-registers the provider. */
export function antigravityCatalogRevision(): number { return revision; }

const leases = new Map<string, number>();

/** Live agy processes lease their executable; the installer never removes
 * or replaces a leased runtime version. Returns the release function. */
export function acquireAntigravityBinary(binary: string): () => void {
	leases.set(binary, (leases.get(binary) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const count = (leases.get(binary) ?? 1) - 1;
		if (count <= 0) leases.delete(binary);
		else leases.set(binary, count);
	};
}

export function antigravityBinariesInUse(): ReadonlySet<string> { return new Set(leases.keys()); }

const activeTempDirs = new Set<string>();

/** Track active per-process TMPDIRs so startup cleanup never deletes a live run dir. */
export function trackAntigravityTempDir(dir: string): () => void {
	activeTempDirs.add(dir);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		activeTempDirs.delete(dir);
	};
}

export function isAntigravityTempDirActive(dir: string): boolean {
	return activeTempDirs.has(dir);
}

const accountProcesses = new Map<string, Set<() => Promise<void> | void>>();

/** Register a live agy process for an account so sign-in/sign-out/remove can stop it. */
export function registerAntigravityProcess(accountId: string, stop: () => Promise<void> | void): () => void {
	let set = accountProcesses.get(accountId);
	if (!set) {
		set = new Set();
		accountProcesses.set(accountId, set);
	}
	set.add(stop);
	return () => {
		const current = accountProcesses.get(accountId);
		if (!current) return;
		current.delete(stop);
		if (current.size === 0) accountProcesses.delete(accountId);
	};
}

export async function killAntigravityAccountProcesses(accountId: string): Promise<void> {
	const set = accountProcesses.get(accountId);
	if (!set || set.size === 0) return;
	const stops = [...set];
	await Promise.allSettled(stops.map((stop) => stop()));
}
