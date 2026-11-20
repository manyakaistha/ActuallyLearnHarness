"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
	AntigravityAccountStatus,
	AntigravityActionRequest,
	AntigravityRuntimeAction,
	AntigravityStatus,
	UserSettings,
} from "@/src/core";
import {
	ANTIGRAVITY_API,
	ANTIGRAVITY_INTENT,
	formatLocalTime,
	isAccountPaused,
	isAntigravityStatus,
} from "@/components/antigravity-shared";
import { notifySettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

const BUTTON_CLASS = "cursor-pointer disabled:cursor-not-allowed";
const INPUT_CLASS =
	"h-7 min-w-0 rounded-sm border border-border bg-background px-1.5 font-ui text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/50";
const GOOGLE_OAUTH_PREFIX = "https://accounts.google.com/";
const POLL_INTERVAL_MS = 1_500;
const MAX_ACCOUNT_NAME_LEN = 40;

function needsPolling(status: AntigravityStatus | null): boolean {
	if (!status?.enabled) return false;
	if (status.runtime.state === "installing") return true;
	return status.accounts.some((a) => Boolean(a.signIn) || Boolean(a.operation) || a.state === "signing-in");
}

function modelsSignature(status: AntigravityStatus): string {
	return status.models.map((m) => m.id).join("\0");
}

function accountSignedInChanged(prev: AntigravityStatus, next: AntigravityStatus): boolean {
	return next.accounts.some((account) => {
		const prior = prev.accounts.find((a) => a.id === account.id);
		return account.state === "signed-in" && prior?.state !== "signed-in";
	});
}

function isSafeGoogleAuthUrl(url: string | undefined): url is string {
	return typeof url === "string" && url.startsWith(GOOGLE_OAUTH_PREFIX);
}

type RowMode = "idle" | "rename" | "confirm-sign-out" | "confirm-remove";

function AntigravitySignInPanel({
	account,
	busy,
	onSubmitCode,
	onCancelSignIn,
}: {
	account: AntigravityAccountStatus;
	busy: boolean;
	onSubmitCode: (accountId: string, code: string) => Promise<void>;
	onCancelSignIn: (accountId: string) => Promise<void>;
}) {
	const signIn = account.signIn;
	const [code, setCode] = useState("");
	if (!signIn) return null;

	const safeUrl = isSafeGoogleAuthUrl(signIn.authorizationUrl) ? signIn.authorizationUrl : null;
	const submit = () => {
		const trimmed = code.trim();
		if (!trimmed || busy) return;
		setCode("");
		void onSubmitCode(account.id, trimmed);
	};

	return (
		<div
			data-testid={`antigravity-signin-panel-${account.id}`}
			className="mt-2 space-y-2 rounded-sm border border-border/60 bg-background/60 p-2.5"
		>
			<div className="flex flex-wrap items-center gap-2">
				{safeUrl && (
					<Button
						type="button"
						size="xs"
						variant="outline"
						className={BUTTON_CLASS}
						data-testid={`antigravity-open-google-signin-${account.id}`}
						onClick={() => window.open(safeUrl, "_blank", "noopener,noreferrer")}
					>
						Open Google sign-in
					</Button>
				)}
				<span className="text-[11px] text-muted-foreground" data-testid={`antigravity-signin-expires-${account.id}`}>
					Expires at {formatLocalTime(signIn.expiresAt)}
				</span>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground">
				Sign in with the Google account for {account.name}, then copy the code the Antigravity page shows and paste it here.
			</p>
			{!signIn.awaitingCode && !safeUrl && (
				<p className="text-[11px] text-muted-foreground">Preparing sign-in…</p>
			)}
			{signIn.hint && (
				<p className="text-[11px] text-muted-foreground" data-testid={`antigravity-signin-hint-${account.id}`}>
					{signIn.hint}
				</p>
			)}
			<form
				className="flex flex-wrap items-center gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					submit();
				}}
			>
				<input
					type="text"
					value={code}
					onChange={(e) => setCode(e.target.value)}
					placeholder="Paste code…"
					aria-label={`Sign-in code for ${account.name}`}
					autoComplete="off"
					spellCheck={false}
					disabled={busy}
					data-testid={`antigravity-signin-code-${account.id}`}
					className={`${INPUT_CLASS} flex-1 font-mono`}
				/>
				<Button
					type="button"
					size="xs"
					variant="outline"
					className={BUTTON_CLASS}
					disabled={busy || !code.trim()}
					onClick={submit}
					data-testid={`antigravity-signin-submit-${account.id}`}
				>
					Submit
				</Button>
				<Button
					type="button"
					size="xs"
					variant="ghost"
					className={BUTTON_CLASS}
					disabled={busy}
					onClick={() => void onCancelSignIn(account.id)}
					data-testid={`antigravity-signin-cancel-${account.id}`}
				>
					Cancel
				</Button>
			</form>
		</div>
	);
}

function AntigravityAccountRow({
	account,
	hasRuntime,
	globalBusy,
	rowInFlight,
	onAction,
}: {
	account: AntigravityAccountStatus;
	hasRuntime: boolean;
	globalBusy: boolean;
	rowInFlight: boolean;
	onAction: (request: AntigravityActionRequest) => Promise<boolean>;
}) {
	const [mode, setMode] = useState<RowMode>("idle");
	const [renameDraft, setRenameDraft] = useState(account.name);

	const opBusy = Boolean(account.operation) || rowInFlight || globalBusy;
	const signInPanelBusy = rowInFlight || globalBusy || (Boolean(account.operation) && account.operation !== "sign-in");
	const paused = isAccountPaused(account);
	const modelCountLabel = `${account.models.length} ${account.models.length === 1 ? "model" : "models"}`;

	useEffect(() => {
		if (account.operation && mode !== "idle") setMode("idle");
	}, [account.operation, mode]);

	useEffect(() => {
		if (mode === "confirm-sign-out" && account.state !== "signed-in") setMode("idle");
	}, [account.state, mode]);

	const openRename = () => {
		setRenameDraft(account.name);
		setMode("rename");
	};

	const submitRename = async () => {
		const trimmed = renameDraft.trim();
		if (!trimmed || trimmed.length > MAX_ACCOUNT_NAME_LEN || opBusy) return;
		const ok = await onAction({ action: "rename-account", accountId: account.id, name: trimmed });
		if (ok) setMode("idle");
	};

	const confirmAction = async (action: "sign-out" | "remove-account") => {
		const ok = await onAction({ action, accountId: account.id });
		if (ok) setMode("idle");
	};

	const renderStateBadge = () => {
		if (account.state === "signing-in" || account.signIn) {
			return (
				<span
					data-testid={`antigravity-account-state-${account.id}`}
					className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
				>
					Signing in…
				</span>
			);
		}
		if (account.state === "error") {
			return (
				<span
					data-testid={`antigravity-account-state-${account.id}`}
					className="rounded bg-error/10 px-1.5 py-0.5 text-[11px] text-error"
				>
					{account.error || "Error"}
				</span>
			);
		}
		if (account.state === "signed-out") {
			return (
				<span
					data-testid={`antigravity-account-state-${account.id}`}
					className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
				>
					Signed out
				</span>
			);
		}
		return (
			<>
				{account.active && (
					<span
						data-testid={`antigravity-account-active-${account.id}`}
						className="rounded bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-foreground"
					>
						Active
					</span>
				)}
				{paused && account.pausedUntil !== undefined && (
					<span
						data-testid={`antigravity-account-paused-${account.id}`}
						className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
					>
						Paused until {formatLocalTime(account.pausedUntil)}
					</span>
				)}
			</>
		);
	};

	return (
		<div data-testid={`antigravity-account-${account.id}`} className="px-3 py-2">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<span className="font-ui text-xs font-medium text-foreground" data-testid={`antigravity-account-name-${account.id}`}>
						{account.name}
					</span>
					<span className="truncate text-xs text-muted-foreground" data-testid={`antigravity-account-email-${account.id}`}>
						{account.email ?? "Not signed in"}
					</span>
					{account.tier && (
						<span className="text-xs text-muted-foreground" data-testid={`antigravity-account-tier-${account.id}`}>
							{account.tier}
						</span>
					)}
					{account.state === "signed-in" && (
						<span className="text-[11px] text-muted-foreground" data-testid={`antigravity-account-models-${account.id}`}>
							{modelCountLabel}
						</span>
					)}
					{renderStateBadge()}
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					{!account.active && (
						<Button
							type="button"
							size="xs"
							variant="outline"
							className={BUTTON_CLASS}
							disabled={opBusy}
							onClick={() => void onAction({ action: "activate", accountId: account.id })}
							data-testid={`antigravity-activate-${account.id}`}
						>
							Make active
						</Button>
					)}
					{(account.state === "signed-out" || account.state === "error") && !account.signIn && (
						<Button
							type="button"
							size="xs"
							variant="outline"
							className={BUTTON_CLASS}
							disabled={opBusy || !hasRuntime}
							onClick={() => void onAction({ action: "sign-in", accountId: account.id })}
							data-testid={`antigravity-signin-${account.id}`}
						>
							Sign in
						</Button>
					)}
					{account.state === "signed-in" && (
						<>
							<Button
								type="button"
								size="xs"
								variant="outline"
								className={BUTTON_CLASS}
								disabled={opBusy || !hasRuntime}
								onClick={() => void onAction({ action: "refresh", accountId: account.id })}
								data-testid={`antigravity-refresh-${account.id}`}
							>
								Refresh models
							</Button>
							<Button
								type="button"
								size="xs"
								variant="ghost"
								className={BUTTON_CLASS}
								disabled={opBusy}
								onClick={() => setMode((m) => (m === "confirm-sign-out" ? "idle" : "confirm-sign-out"))}
								data-testid={`antigravity-signout-${account.id}`}
							>
								Sign out
							</Button>
						</>
					)}
					<Button
						type="button"
						size="xs"
						variant="ghost"
						className={BUTTON_CLASS}
						disabled={opBusy}
						onClick={() => (mode === "rename" ? setMode("idle") : openRename())}
						data-testid={`antigravity-rename-${account.id}`}
					>
						Rename
					</Button>
					<Button
						type="button"
						size="xs"
						variant="ghost"
						className={`${BUTTON_CLASS} text-muted-foreground hover:text-error`}
						disabled={opBusy}
						onClick={() => setMode((m) => (m === "confirm-remove" ? "idle" : "confirm-remove"))}
						data-testid={`antigravity-remove-account-${account.id}`}
					>
						Remove
					</Button>
				</div>
			</div>

			{account.error && account.state !== "error" && (
				<p role="alert" className="mt-1 text-xs text-error" data-testid={`antigravity-account-error-${account.id}`}>
					{account.error}
				</p>
			)}

			{mode === "rename" && (
				<form
					className="mt-2 flex flex-wrap items-center gap-2"
					data-testid={`antigravity-rename-form-${account.id}`}
					onSubmit={(e) => {
						e.preventDefault();
						void submitRename();
					}}
				>
					<input
						type="text"
						value={renameDraft}
						maxLength={MAX_ACCOUNT_NAME_LEN}
						onChange={(e) => setRenameDraft(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								e.preventDefault();
								e.stopPropagation();
								setMode("idle");
							}
						}}
						placeholder="Account name"
						aria-label={`Rename ${account.name}`}
						autoFocus
						disabled={opBusy}
						data-testid={`antigravity-rename-input-${account.id}`}
						className={`${INPUT_CLASS} w-44`}
					/>
					<Button
						type="button"
						size="xs"
						variant="outline"
						className={BUTTON_CLASS}
						disabled={opBusy || renameDraft.trim().length === 0 || renameDraft.trim().length > MAX_ACCOUNT_NAME_LEN}
						onClick={() => void submitRename()}
						data-testid={`antigravity-rename-save-${account.id}`}
					>
						Save
					</Button>
					<Button
						type="button"
						size="xs"
						variant="ghost"
						className={BUTTON_CLASS}
						disabled={opBusy}
						onClick={() => setMode("idle")}
						data-testid={`antigravity-rename-cancel-${account.id}`}
					>
						Cancel
					</Button>
				</form>
			)}

			{mode === "confirm-sign-out" && (
				<div
					className="mt-2 flex flex-wrap items-center gap-2 rounded-sm border border-border/60 bg-background/60 px-2.5 py-2"
					data-testid={`antigravity-signout-confirm-${account.id}`}
				>
					<span className="text-xs text-muted-foreground">Sign out of {account.name}?</span>
					<Button
						type="button"
						size="xs"
						variant="outline"
						className={BUTTON_CLASS}
						disabled={opBusy}
						onClick={() => void confirmAction("sign-out")}
						data-testid={`antigravity-signout-confirm-btn-${account.id}`}
					>
						Confirm sign out
					</Button>
					<Button
						type="button"
						size="xs"
						variant="ghost"
						className={BUTTON_CLASS}
						disabled={opBusy}
						onClick={() => setMode("idle")}
						data-testid={`antigravity-signout-cancel-${account.id}`}
					>
						Cancel
					</Button>
				</div>
			)}

			{mode === "confirm-remove" && (
				<div
					className="mt-2 flex flex-wrap items-center gap-2 rounded-sm border border-border/60 bg-background/60 px-2.5 py-2"
					data-testid={`antigravity-remove-confirm-${account.id}`}
				>
					<span className="text-xs text-muted-foreground">
						Removes this account and its private Antigravity folder from LearnHarness.
					</span>
					<Button
						type="button"
						size="xs"
						variant="destructive"
						className={BUTTON_CLASS}
						disabled={opBusy}
						onClick={() => void confirmAction("remove-account")}
						data-testid={`antigravity-remove-confirm-btn-${account.id}`}
					>
						Confirm remove
					</Button>
					<Button
						type="button"
						size="xs"
						variant="ghost"
						className={BUTTON_CLASS}
						disabled={opBusy}
						onClick={() => setMode("idle")}
						data-testid={`antigravity-remove-cancel-${account.id}`}
					>
						Cancel
					</Button>
				</div>
			)}

			{account.signIn && (
				<AntigravitySignInPanel
					account={account}
					busy={signInPanelBusy}
					onSubmitCode={(accountId, code) => onAction({ action: "submit-code", accountId, code }).then(() => undefined)}
					onCancelSignIn={(accountId) => onAction({ action: "cancel-sign-in", accountId }).then(() => undefined)}
				/>
			)}
		</div>
	);
}

export function AntigravityInstallationStatus() {
	const [status, setStatus] = useState<AntigravityStatus | null>(null);
	const [saving, setSaving] = useState(false);
	const [actingRuntime, setActingRuntime] = useState(false);
	const [addingAccount, setAddingAccount] = useState(false);
	const [addNameDraft, setAddNameDraft] = useState("");
	const [addBusy, setAddBusy] = useState(false);
	const [pendingAccounts, setPendingAccounts] = useState<ReadonlySet<string>>(() => new Set());
	const [error, setError] = useState<string | null>(null);
	const readRequest = useRef<AbortController | null>(null);
	const lastStatus = useRef<AntigravityStatus | null>(null);
	const mounted = useRef(true);

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			readRequest.current?.abort();
		};
	}, []);

	const startRead = useCallback(() => {
		readRequest.current?.abort();
		const controller = new AbortController();
		readRequest.current = controller;
		return controller;
	}, []);

	const acceptStatus = useCallback((next: AntigravityStatus, notifyExplicit = false) => {
		const last = lastStatus.current;
		lastStatus.current = next;
		setStatus(next);
		if (
			last &&
			(notifyExplicit ||
				last.runtime.version !== next.runtime.version ||
				last.activeAccountId !== next.activeAccountId ||
				last.modelsUpdatedAt !== next.modelsUpdatedAt ||
				modelsSignature(last) !== modelsSignature(next) ||
				accountSignedInChanged(last, next))
		) {
			notifySettingsSaved("antigravity");
		}
	}, []);

	const read = useCallback(
		async ({ clearError = true, checkUpdates = false } = {}) => {
			const controller = startRead();
			const fetchStatus = async (url: string) => {
				const response = await fetch(url, { cache: "no-store", signal: controller.signal, headers: ANTIGRAVITY_INTENT });
				if (!response.ok) throw new Error("status unavailable");
				const next: unknown = await response.json();
				if (!isAntigravityStatus(next)) throw new Error("invalid status");
				return next;
			};
			let next: AntigravityStatus;
			try {
				next = await fetchStatus(ANTIGRAVITY_API);
			} catch {
				if (!controller.signal.aborted && mounted.current && clearError) {
					setError("Could not load Antigravity status.");
				}
				return;
			}
			if (controller.signal.aborted || !mounted.current) return;
			acceptStatus(next);
			if (clearError) setError(null);
			if (!checkUpdates || !next.enabled || !next.runtime.version || needsPolling(next)) return;
			const checked = await fetchStatus(`${ANTIGRAVITY_API}?checkUpdates=1`).catch(() => null);
			if (checked && !controller.signal.aborted && mounted.current) acceptStatus(checked);
		},
		[acceptStatus, startRead],
	);

	useEffect(() => {
		void read({ checkUpdates: true });
	}, [read]);

	useEffect(() => {
		if (saving || actingRuntime) return;
		const onFocus = () => {
			void read({ clearError: false, checkUpdates: true });
		};
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [saving, actingRuntime, read]);

	const enabled = status?.enabled === true;
	const polling = needsPolling(status);
	useEffect(() => {
		if (!enabled || !polling || saving || actingRuntime) return;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout>;
		const poll = async () => {
			await read({ clearError: false });
			if (!stopped) timer = setTimeout(poll, POLL_INTERVAL_MS);
		};
		timer = setTimeout(poll, POLL_INTERVAL_MS);
		return () => {
			stopped = true;
			clearTimeout(timer);
		};
	}, [enabled, polling, saving, actingRuntime, read]);

	const save = async (next: boolean) => {
		if (!status) return;
		readRequest.current?.abort();
		setSaving(true);
		setError(null);
		let recheck = false;
		try {
			const response = await fetch("/api/settings/antigravity", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }),
			});
			if (!response.ok) throw new Error("settings write failed");
			const { settings } = (await response.json()) as { settings: UserSettings };
			const saved = settings?.antigravity?.enabled;
			if (typeof saved !== "boolean") throw new Error("invalid settings response");
			if (mounted.current) {
				acceptStatus({ ...status, enabled: saved });
				notifySettingsSaved("antigravity");
				recheck = saved;
			}
		} catch {
			if (mounted.current) setError("Could not save Antigravity settings.");
		} finally {
			if (mounted.current) {
				setSaving(false);
				if (recheck) void read({ checkUpdates: true });
			}
		}
	};

	const postAction = useCallback(
		async (payload: AntigravityActionRequest): Promise<boolean> => {
			readRequest.current?.abort();
			setError(null);
			let recheck = false;
			try {
				const response = await fetch(ANTIGRAVITY_API, {
					method: "POST",
					headers: { ...ANTIGRAVITY_INTENT, "Content-Type": "application/json" },
					body: JSON.stringify(payload),
				});
				const body = (await response.json().catch(() => null)) as AntigravityStatus | { error?: unknown } | null;
				if (!mounted.current) return false;
				if (response.ok && isAntigravityStatus(body)) {
					const explicitNotify =
						payload.action === "refresh" ||
						payload.action === "activate" ||
						payload.action === "sign-out" ||
						payload.action === "remove-account";
					acceptStatus(body, explicitNotify);
					return true;
				}
				const message = (body as { error?: unknown } | null)?.error;
				setError(typeof message === "string" ? message : "Could not change Antigravity. Try again.");
				recheck = true;
				return false;
			} catch {
				if (mounted.current) {
					setError("Could not change Antigravity. Try again.");
					recheck = true;
				}
				return false;
			} finally {
				if (mounted.current && recheck) void read({ clearError: false });
			}
		},
		[acceptStatus, read],
	);

	const runRuntime = async (action: AntigravityRuntimeAction) => {
		setActingRuntime(true);
		try {
			await postAction({ action });
		} finally {
			if (mounted.current) setActingRuntime(false);
		}
	};

	const runAccount = useCallback(
		async (request: AntigravityActionRequest): Promise<boolean> => {
			const accountId = request.accountId;
			if (accountId) {
				setPendingAccounts((prev) => {
					const next = new Set(prev);
					next.add(accountId);
					return next;
				});
			}
			try {
				return await postAction(request);
			} finally {
				if (accountId && mounted.current) {
					setPendingAccounts((prev) => {
						const next = new Set(prev);
						next.delete(accountId);
						return next;
					});
				}
			}
		},
		[postAction],
	);

	const submitAddAccount = async () => {
		const trimmed = addNameDraft.trim();
		if (!trimmed || trimmed.length > MAX_ACCOUNT_NAME_LEN || addBusy || saving) return;
		setAddBusy(true);
		try {
			const ok = await postAction({ action: "add-account", name: trimmed });
			if (ok && mounted.current) {
				setAddNameDraft("");
				setAddingAccount(false);
			}
		} finally {
			if (mounted.current) setAddBusy(false);
		}
	};

	const runtime = status?.runtime;
	const version = runtime?.version ?? null;
	const updateAvailable = runtime?.updateAvailable === true;
	const runtimeBusy = saving || actingRuntime || runtime?.state === "installing";
	const runtimeLabel =
		runtime?.state === "installing"
			? ["Installing…", runtime.progress].filter(Boolean).join(" ")
			: !status?.platformSupported
				? "Unavailable on this platform"
				: version
					? `Version ${version}${updateAvailable ? " · update available" : ""}`
					: "Not installed";

	const runtimeButton = (action: AntigravityRuntimeAction, label: string) => (
		<Button
			type="button"
			size="xs"
			variant="outline"
			className={BUTTON_CLASS}
			disabled={runtimeBusy}
			onClick={() => void runRuntime(action)}
			data-testid={`antigravity-${action}`}
		>
			{label}
		</Button>
	);

	return (
		<div className="space-y-2" data-testid="antigravity-installation">
			<div className="flex items-center gap-3">
				<span className="font-prose text-(length:--lh-prose-size) text-foreground">Antigravity</span>
				<Toggle
					label="Antigravity"
					checked={enabled}
					disabled={!status || saving || actingRuntime}
					onChange={(next) => void save(next)}
				/>
			</div>
			{error && (
				<p role="alert" className="text-xs text-error" data-testid="antigravity-error">
					{error}
				</p>
			)}
			{enabled && status && (
				<>
					<div className="flex flex-wrap items-center gap-3">
						<span role="status" className="text-xs text-muted-foreground" data-testid="antigravity-runtime-status">
							{runtimeLabel}
						</span>
						{status.platformSupported && !version && runtimeButton("install", "Install")}
						{updateAvailable && runtimeButton("update", "Update")}
						{version && runtimeButton("remove", "Remove downloaded runtime")}
					</div>
					{runtime?.error && error !== runtime.error && (
						<p role="alert" className="text-xs text-error" data-testid="antigravity-runtime-error">
							{runtime.error}
						</p>
					)}

					<div className="space-y-2 pt-1" data-testid="antigravity-accounts-section">
						{status.accounts.length > 0 && (
							<div
								className="divide-y divide-border/60 rounded-md border border-border/60 bg-card/30"
								data-testid="antigravity-accounts-list"
							>
								{status.accounts.map((account) => (
									<AntigravityAccountRow
										key={account.id}
										account={account}
										hasRuntime={Boolean(version)}
										globalBusy={saving}
										rowInFlight={pendingAccounts.has(account.id)}
										onAction={runAccount}
									/>
								))}
							</div>
						)}

						<div className="flex flex-wrap items-center gap-2">
							{addingAccount ? (
								<form
									className="flex flex-wrap items-center gap-2"
									data-testid="antigravity-add-account-form"
									onSubmit={(e) => {
										e.preventDefault();
										void submitAddAccount();
									}}
								>
									<input
										type="text"
										value={addNameDraft}
										maxLength={MAX_ACCOUNT_NAME_LEN}
										onChange={(e) => setAddNameDraft(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Escape") {
												e.preventDefault();
												e.stopPropagation();
												setAddingAccount(false);
												setAddNameDraft("");
											}
										}}
										placeholder="Paid, Student…"
										aria-label="New account name"
										autoFocus
										disabled={addBusy || saving}
										data-testid="antigravity-add-account-input"
										className={`${INPUT_CLASS} w-44`}
									/>
									<Button
										type="button"
										size="xs"
										variant="outline"
										className={BUTTON_CLASS}
										disabled={
											addBusy ||
											saving ||
											addNameDraft.trim().length === 0 ||
											addNameDraft.trim().length > MAX_ACCOUNT_NAME_LEN
										}
										onClick={() => void submitAddAccount()}
										data-testid="antigravity-add-account-submit"
									>
										Add
									</Button>
									<Button
										type="button"
										size="xs"
										variant="ghost"
										className={BUTTON_CLASS}
										disabled={addBusy}
										onClick={() => {
											setAddingAccount(false);
											setAddNameDraft("");
										}}
										data-testid="antigravity-add-account-cancel"
									>
										Cancel
									</Button>
								</form>
							) : (
								<Button
									type="button"
									size="xs"
									variant="outline"
									className={BUTTON_CLASS}
									disabled={saving}
									onClick={() => setAddingAccount(true)}
									data-testid="antigravity-add-account"
								>
									Add account
								</Button>
							)}
						</div>

						<p className="text-xs leading-relaxed text-muted-foreground" data-testid="antigravity-accounts-note">
							Each account keeps its own Google sign-in. When the active account runs out of quota, LearnHarness switches to the next one and tells you in the chat.
						</p>
					</div>

					<p className="text-xs leading-relaxed text-muted-foreground">
						LearnHarness downloads Google’s Antigravity CLI (about 220 MB) and uses private profiles. Your Antigravity plan’s limits apply.
					</p>
					<p className="text-xs leading-relaxed text-muted-foreground">
						Verify AI claims independently—they may be inaccurate, incomplete, misleading, or outdated.
					</p>
				</>
			)}
		</div>
	);
}
