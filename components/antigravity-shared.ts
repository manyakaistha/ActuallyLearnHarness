import {
	ANTIGRAVITY_REQUEST_HEADER,
	type AntigravityAccountStatus,
	type AntigravityStatus,
} from "@/src/core";

export const ANTIGRAVITY_API = "/api/antigravity";
export const ANTIGRAVITY_INTENT = { [ANTIGRAVITY_REQUEST_HEADER]: "1" } as const;

function isAntigravityAccount(value: unknown): value is AntigravityAccountStatus {
	if (!value || typeof value !== "object") return false;
	const a = value as Partial<AntigravityAccountStatus>;
	if (typeof a.id !== "string" || typeof a.name !== "string") return false;
	if (a.email !== null && typeof a.email !== "string") return false;
	if (a.tier !== null && typeof a.tier !== "string") return false;
	if (typeof a.active !== "boolean" || typeof a.state !== "string") return false;
	if (!Array.isArray(a.models)) return false;
	if (a.signIn !== undefined) {
		if (!a.signIn || typeof a.signIn !== "object") return false;
		if (typeof a.signIn.awaitingCode !== "boolean" || typeof a.signIn.expiresAt !== "number") return false;
		if (a.signIn.authorizationUrl !== undefined && typeof a.signIn.authorizationUrl !== "string") return false;
		if (a.signIn.hint !== undefined && typeof a.signIn.hint !== "string") return false;
	}
	return true;
}

/** Never trust a response body's shape before rendering it. */
export function isAntigravityStatus(value: unknown): value is AntigravityStatus {
	if (!value || typeof value !== "object") return false;
	const status = value as Partial<AntigravityStatus>;
	if (typeof status.enabled !== "boolean") return false;
	if (typeof status.platformSupported !== "boolean") return false;
	if (!status.runtime || typeof status.runtime !== "object" || typeof status.runtime.state !== "string") return false;
	if (!Array.isArray(status.accounts) || !status.accounts.every(isAntigravityAccount)) return false;
	if (status.activeAccountId !== null && typeof status.activeAccountId !== "string") return false;
	if (!Array.isArray(status.models)) return false;
	return true;
}

/** Local 24-hour HH:MM time from an epoch-ms timestamp. */
export function formatLocalTime(epochMs: number): string {
	const d = new Date(epochMs);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

export function isAccountPaused(account: Pick<AntigravityAccountStatus, "pausedUntil">, now = Date.now()): boolean {
	return typeof account.pausedUntil === "number" && Number.isFinite(account.pausedUntil) && account.pausedUntil > now;
}
