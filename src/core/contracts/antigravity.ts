/** Google's official Antigravity CLI (`agy`) driven over ACP. LearnHarness
 * manages the runtime and one private profile per Google account; agy owns
 * sign-in and billing. */
export const ANTIGRAVITY_PROVIDER = "antigravity";

/** LearnHarness thinking levels agy encodes as model-id suffixes. */
export const ANTIGRAVITY_THINKING_SUFFIXES = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AntigravityThinkingSuffix = (typeof ANTIGRAVITY_THINKING_SUFFIXES)[number];

/** One selectable base model (agy's `model` config option value). */
export interface AntigravityModel {
	/** Base id, e.g. `gemini-4-neon`; the LearnHarness model id. */
	id: string;
	name: string;
	/** Supported thinking suffixes; empty when the model has a single variant. */
	thinkingLevels: AntigravityThinkingSuffix[];
	/** Context window agy reported after selecting this model (differs per model). */
	contextWindow?: number | null;
}

export interface AntigravityCatalog {
	models: AntigravityModel[];
	/** Context window agy reported for its session, when known. */
	contextWindow: number | null;
	updatedAt: number;
}

export type AntigravityRuntimeState = "not-installed" | "installing" | "installed" | "error";

/** Per-account login state. "signing-in" covers the whole `agy acp --login`
 * flow (link shown, waiting for the pasted code, verifying). */
export type AntigravityAccountState = "signed-out" | "signing-in" | "signed-in" | "error";

/** Per-account operation in progress (one at a time per account; other
 * accounts keep working). */
export type AntigravityAccountOperation = "sign-in" | "sign-out" | "refresh" | "remove";

/** One Google account LearnHarness runs agy with. Each account has its own
 * private profile folder and login file; nothing here is a secret. */
export interface AntigravityAccountStatus {
	/** Opaque LearnHarness id (random UUID). Never a path. */
	id: string;
	/** User-given short name, e.g. "Paid". */
	name: string;
	/** `id_token_email` from this account's own login file; null when signed out. */
	email: string | null;
	/** Plan tier agy reports, e.g. "Google AI Pro". */
	tier: string | null;
	/** Every Antigravity turn runs on the active account. */
	active: boolean;
	state: AntigravityAccountState;
	operation?: AntigravityAccountOperation;
	/** Epoch ms until which failover skips this account (quota reached). */
	pausedUntil?: number;
	/** Present only while this account's sign-in is in progress. */
	signIn?: {
		/** Validated https://accounts.google.com/o/oauth2/auth link to open. */
		authorizationUrl?: string;
		/** True once agy is waiting for the code the Antigravity page shows. */
		awaitingCode: boolean;
		/** Slow-start / network hint (90 s not started, 30 s no Google link). */
		hint?: string;
		/** Epoch ms when the sign-in gives up (5 minutes). */
		expiresAt: number;
	};
	/** This account's own model catalog. */
	models: AntigravityModel[];
	modelsUpdatedAt: number | null;
	error?: string;
}

/** Settings status. Never carries paths, tokens, codes or raw CLI output. */
export interface AntigravityStatus {
	enabled: boolean;
	/** False when Google publishes no runtime for this OS/CPU. */
	platformSupported: boolean;
	runtime: {
		state: AntigravityRuntimeState;
		version: string | null;
		latestVersion: string | null;
		/** True when the manifest version is newer than the installed runtime. */
		updateAvailable?: boolean;
		/** Human-readable progress while installing. */
		progress?: string;
		error?: string;
	};
	/** In the user's order; failover walks this order from the active one. */
	accounts: AntigravityAccountStatus[];
	activeAccountId: string | null;
	/** The active account's catalog: what the model pickers offer. */
	models: AntigravityModel[];
	modelsUpdatedAt: number | null;
}

/** Runtime-wide actions (no accountId). */
export type AntigravityRuntimeAction = "install" | "update" | "remove";
/** Account actions: all but "add-account" need `accountId`. */
export type AntigravityAccountAction =
	| "add-account"
	| "rename-account"
	| "activate"
	| "sign-in"
	| "submit-code"
	| "cancel-sign-in"
	| "sign-out"
	| "refresh"
	| "remove-account";
export type AntigravityAction = AntigravityRuntimeAction | AntigravityAccountAction;
export const ANTIGRAVITY_ACTIONS: readonly AntigravityAction[] = [
	"install", "update", "remove",
	"add-account", "rename-account", "activate", "sign-in", "submit-code", "cancel-sign-in", "sign-out", "refresh", "remove-account",
];

/** POST /api/antigravity body. `name` for add/rename (1–40 chars after trim),
 * `code` for submit-code: the code the Antigravity page shows, or that page's
 * full callback URL. The code is validated server-side, written to agy's
 * stdin, and never logged, stored or echoed. */
export interface AntigravityActionRequest {
	action: AntigravityAction;
	accountId?: string;
	name?: string;
	code?: string;
}

/** Same-origin intent header for /api/antigravity, like Claude Code's. */
export const ANTIGRAVITY_REQUEST_HEADER = "x-learnharness-antigravity";
