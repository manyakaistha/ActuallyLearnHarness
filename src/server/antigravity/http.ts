import {
	ANTIGRAVITY_ACTIONS,
	ANTIGRAVITY_REQUEST_HEADER,
	type AntigravityAction,
	type AntigravityActionRequest,
	type AntigravityStatus,
} from "../../core/contracts/antigravity.ts";
import { subscriptionRequestOrigin } from "../desktop-access.ts";
import { antigravityAccounts, AntigravityAccountError, type AntigravityAccountManager } from "./account.ts";
import { antigravityEnabled } from "./config.ts";
import { AntigravityRuntimeError, antigravityInstallation, isNewerAntigravityVersion } from "./installation.ts";

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };

export class ActionFailure extends Error {
	constructor(message: string, readonly status: number) { super(message); }
}

const ACTION_ERRORS: Record<AntigravityAction, string> = {
	install: "Could not install the Antigravity runtime. Try again.",
	update: "Could not update the Antigravity runtime. Try again.",
	remove: "Could not remove the Antigravity runtime. Try again.",
	"add-account": "Could not add the Antigravity account. Try again.",
	"rename-account": "Could not rename the Antigravity account. Try again.",
	activate: "Could not activate the Antigravity account. Try again.",
	"sign-in": "Could not sign in to Antigravity. Try again.",
	"submit-code": "Could not submit the Antigravity sign-in code. Try again.",
	"cancel-sign-in": "Could not cancel the Antigravity sign-in. Try again.",
	"sign-out": "Could not sign out of Antigravity. Try again.",
	refresh: "Could not refresh the Antigravity models. Try again.",
	"remove-account": "Could not remove the Antigravity account. Try again.",
};

function background(action: AntigravityAction): boolean {
	return action === "install" || action === "update" || action === "sign-in";
}

export interface AntigravityControllerDeps {
	enabled?: () => boolean;
	accounts?: AntigravityAccountManager;
	installation?: typeof antigravityInstallation;
}

export function createAntigravityController({
	enabled: isEnabled = antigravityEnabled,
	accounts = antigravityAccounts,
	installation = antigravityInstallation,
}: AntigravityControllerDeps = {}) {
	const { platformSupported, currentRuntime, checkLatestVersion, latestVersion, installRuntime, removeRuntime } = installation;

	let runtimeActive: "install" | "update" | "remove" | null = null;
	let progress: string | undefined;
	let runtimeError: string | undefined;

	function status(): AntigravityStatus {
		const enabled = isEnabled();
		const current = currentRuntime();
		const latest = latestVersion();
		const installing = runtimeActive === "install" || runtimeActive === "update";
		const accountState = accounts.allAccountStatuses();
		return {
			enabled,
			platformSupported,
			runtime: {
				state: installing ? "installing" : runtimeError ? "error" : current ? "installed" : "not-installed",
				version: current?.version ?? null,
				latestVersion: latest,
				...(current && latest && isNewerAntigravityVersion(latest, current.version) ? { updateAvailable: true } : {}),
				...(installing && progress ? { progress } : {}),
				...(runtimeError ? { error: runtimeError } : {}),
			},
			accounts: accountState.accounts,
			activeAccountId: accountState.activeAccountId,
			models: accountState.models,
			modelsUpdatedAt: accountState.modelsUpdatedAt,
		};
	}

	async function readStatus(checkUpdates: boolean): Promise<AntigravityStatus> {
		if (checkUpdates && isEnabled() && currentRuntime() && !runtimeActive) await checkLatestVersion();
		return status();
	}

	function requireAccountId(request: AntigravityActionRequest): string {
		if (typeof request.accountId !== "string" || !request.accountId.trim()) {
			throw new ActionFailure("accountId is required.", 400);
		}
		return request.accountId;
	}

	async function runRuntimeAction(action: "install" | "update" | "remove"): Promise<AntigravityStatus> {
		if (runtimeActive) throw new ActionFailure("An Antigravity runtime action is already in progress.", 409);
		if ((action === "update" || action === "remove") && accounts.anyOperationRunning()) {
			throw new ActionFailure("An Antigravity account operation is in progress. Try again in a moment.", 409);
		}
		if (!platformSupported && (action === "install" || action === "update")) {
			throw new ActionFailure("Google does not publish Antigravity for this platform.", 400);
		}
		runtimeActive = action;
		runtimeError = undefined;

		const work = Promise.resolve().then(async () => {
			if (action === "install" || action === "update") {
				await installRuntime((value) => { progress = value; });
			} else {
				removeRuntime();
			}
		}).catch((error: unknown) => {
			const message = error instanceof AntigravityRuntimeError ? error.message : ACTION_ERRORS[action];
			runtimeError = message;
			throw new ActionFailure(message, 409);
		}).finally(() => {
			runtimeActive = null;
			progress = undefined;
		});

		if (background(action)) void work.catch(() => undefined);
		else await work;
		return status();
	}

	async function runAction(request: AntigravityActionRequest): Promise<AntigravityStatus> {
		const action = request.action;
		if (action === "install" || action === "update" || action === "remove") {
			return runRuntimeAction(action);
		}
		try {
			switch (action) {
				case "add-account":
					accounts.addAccount(request.name);
					return status();
				case "rename-account":
					accounts.renameAccount(requireAccountId(request), request.name);
					return status();
				case "activate":
					accounts.activateAccount(requireAccountId(request));
					return status();
				case "sign-in": {
					const accountId = requireAccountId(request);
					if (runtimeActive) throw new ActionFailure("An Antigravity runtime action is already in progress.", 409);
					accounts.startSignIn(accountId);
					return status();
				}
				case "submit-code":
					accounts.submitSignInCode(requireAccountId(request), request.code);
					return status();
				case "cancel-sign-in":
					await accounts.cancelSignIn(requireAccountId(request));
					return status();
				case "sign-out": {
					const accountId = requireAccountId(request);
					if (runtimeActive === "update" || runtimeActive === "remove") {
						throw new ActionFailure("An Antigravity runtime action is already in progress.", 409);
					}
					await accounts.signOutAccount(accountId);
					return status();
				}
				case "refresh": {
					const accountId = requireAccountId(request);
					if (runtimeActive) throw new ActionFailure("An Antigravity runtime action is already in progress.", 409);
					await accounts.refreshAccountModels(accountId);
					return status();
				}
				case "remove-account":
					await accounts.removeAccount(requireAccountId(request));
					return status();
			}
		} catch (error) {
			if (error instanceof ActionFailure) throw error;
			if (error instanceof AntigravityAccountError) throw new ActionFailure(error.message, error.status);
			throw new ActionFailure(ACTION_ERRORS[action], 500);
		}
	}

	return { status, readStatus, runAction };
}

const defaultController = createAntigravityController();

export interface AntigravityHttpDeps {
	enabled(): boolean;
	readStatus(checkUpdates: boolean): AntigravityStatus | Promise<AntigravityStatus>;
	runAction(request: AntigravityActionRequest): AntigravityStatus | Promise<AntigravityStatus>;
}

export async function antigravityResponse(
	request: Request,
	deps: AntigravityHttpDeps = {
		enabled: antigravityEnabled,
		readStatus: defaultController.readStatus,
		runAction: defaultController.runAction,
	},
): Promise<Response> {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	if ((request.method !== "GET" && request.method !== "POST") || !origin
		|| request.headers.get(ANTIGRAVITY_REQUEST_HEADER) !== "1"
		|| request.headers.get("sec-fetch-site") === "cross-site"
		|| (supplied !== null && supplied !== origin)) {
		return Response.json({ error: "Antigravity controls require a same-origin LearnHarness request." }, { status: 403, headers: HEADERS });
	}
	if (request.method === "GET") {
		const checkUpdates = new URL(request.url).searchParams.get("checkUpdates") === "1";
		return Response.json(await deps.readStatus(checkUpdates), { headers: HEADERS });
	}

	const rawBody = await request.json().catch(() => null);
	if (!deps.enabled()) return Response.json({ error: "Antigravity is disabled." }, { status: 403, headers: HEADERS });
	const body = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) ? rawBody as Partial<AntigravityActionRequest> : null;
	const action = body?.action;
	if (!action || !ANTIGRAVITY_ACTIONS.includes(action)) {
		return Response.json({ error: "Unsupported Antigravity action." }, { status: 400, headers: HEADERS });
	}
	const actionRequest: AntigravityActionRequest = {
		action,
		...(typeof body.accountId === "string" ? { accountId: body.accountId } : {}),
		...(typeof body.name === "string" ? { name: body.name } : {}),
		...(typeof body.code === "string" ? { code: body.code } : {}),
	};
	try {
		return Response.json(await deps.runAction(actionRequest), { status: background(action) ? 202 : 200, headers: HEADERS });
	} catch (error) {
		const failure = error instanceof ActionFailure ? error : new ActionFailure(ACTION_ERRORS[action], 500);
		return Response.json({ error: failure.message }, { status: failure.status, headers: HEADERS });
	}
}
