"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ANTIGRAVITY_PROVIDER, type AntigravityStatus } from "@/src/core";
import {
	ANTIGRAVITY_API,
	ANTIGRAVITY_INTENT,
	formatLocalTime,
	isAccountPaused,
	isAntigravityStatus,
} from "@/components/antigravity-shared";
import { useInteractionLayers } from "@/components/interaction-layers";
import { MenuShell } from "@/components/menu-shell";
import { ModelPickerPill } from "@/components/model-picker-pill";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";

export function AntigravityAccountSwitcher({ selectedModel }: { selectedModel?: string }) {
	const isAntigravity = selectedModel?.startsWith(`${ANTIGRAVITY_PROVIDER}:`) ?? false;
	const [status, setStatus] = useState<AntigravityStatus | null>(null);
	const [open, setOpen] = useState(false);
	const [activating, setActivating] = useState<string | null>(null);
	const anchorRef = useRef<HTMLDivElement>(null);
	const readRequest = useRef<AbortController | null>(null);
	const mounted = useRef(true);
	const interactions = useInteractionLayers();

	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			readRequest.current?.abort();
		};
	}, []);

	const read = useCallback(async () => {
		if (!isAntigravity) return;
		readRequest.current?.abort();
		const controller = new AbortController();
		readRequest.current = controller;
		try {
			const response = await fetch(ANTIGRAVITY_API, {
				cache: "no-store",
				signal: controller.signal,
				headers: ANTIGRAVITY_INTENT,
			});
			if (!response.ok) throw new Error("status unavailable");
			const next: unknown = await response.json();
			if (!isAntigravityStatus(next)) throw new Error("invalid status");
			if (!controller.signal.aborted && mounted.current) setStatus(next);
		} catch {
			if (!controller.signal.aborted && mounted.current) setStatus(null);
		}
	}, [isAntigravity]);

	useEffect(() => {
		if (!isAntigravity) {
			readRequest.current?.abort();
			setStatus(null);
			setOpen(false);
			return;
		}
		void read();
	}, [isAntigravity, read]);

	useSettingsSaved((section) => {
		if (section === "antigravity" && isAntigravity) void read();
	});

	useEffect(() => {
		if (!open) return;
		const onPointerDown = (e: PointerEvent) => {
			const popup = interactions.getTopLayer();
			if (
				popup?.kind !== "popup" ||
				!anchorRef.current?.contains(popup.anchorRef?.current ?? null) ||
				!interactions.isElementEligible(popup.rootRef.current)
			) {
				return;
			}
			const t = e.target as Element;
			if (t instanceof Element && t.closest("[data-lh-menu]")) return;
			if (anchorRef.current && !anchorRef.current.contains(t)) {
				setOpen(false);
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [open, interactions]);

	if (!isAntigravity || !status || !status.enabled || status.accounts.length < 2) {
		return null;
	}

	const activeAccount = status.accounts.find((a) => a.id === status.activeAccountId || a.active) ?? status.accounts[0];
	const activeLabel = activeAccount?.name ?? "Account";

	const activate = async (accountId: string) => {
		if (activating !== null) return;
		setActivating(accountId);
		try {
			const response = await fetch(ANTIGRAVITY_API, {
				method: "POST",
				headers: { ...ANTIGRAVITY_INTENT, "Content-Type": "application/json" },
				body: JSON.stringify({ action: "activate", accountId }),
			});
			const body: unknown = await response.json().catch(() => null);
			if (!mounted.current) return;
			if (response.ok && isAntigravityStatus(body)) {
				setStatus(body);
				setOpen(false);
				notifySettingsSaved("antigravity");
			}
		} catch {
			/* ignore network errors in the quiet switcher */
		} finally {
			if (mounted.current) setActivating(null);
		}
	};

	const now = Date.now();

	return (
		<div ref={anchorRef} className="relative" data-testid="antigravity-account-switcher">
			<ModelPickerPill
				data-testid="antigravity-account-pill"
				onClick={() => {
					const next = !open;
					setOpen(next);
					if (next) void read();
				}}
				aria-expanded={open}
				aria-label={`Antigravity account: ${activeLabel}`}
			>
				{activeLabel}
			</ModelPickerPill>

			{open && (
				<MenuShell
					anchorRef={anchorRef}
					testid="antigravity-account-menu"
					onClose={() => {
						setOpen(false);
						return "closed";
					}}
					preferredSide="up"
					menuClass="flex w-64 flex-col gap-0.5 rounded-xl border bg-card p-2 text-xs shadow-xl"
				>
					{status.accounts.map((account) => {
						const paused = isAccountPaused(account, now);
						const signedIn = account.state === "signed-in";
						const usable = signedIn && !paused && !account.operation;
						const isActive = account.id === status.activeAccountId || account.active;
						const statusNote =
							account.state === "signing-in"
								? "signing in…"
								: !signedIn
									? "signed out"
									: paused && account.pausedUntil !== undefined
										? `paused until ${formatLocalTime(account.pausedUntil)}`
										: account.operation
											? "busy"
											: null;
						const subtitle = [account.email, statusNote].filter(Boolean).join(" · ");

						return (
							<button
								key={account.id}
								type="button"
								disabled={!usable || activating !== null}
								data-testid={`antigravity-account-option-${account.id}`}
								onClick={() => void activate(account.id)}
								className={`flex flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left transition-colors ${
									usable
										? "cursor-pointer text-card-foreground hover:bg-muted"
										: "cursor-not-allowed text-muted-foreground opacity-50"
								} ${isActive ? "bg-muted/60" : ""}`}
							>
								<span className="flex items-center justify-between gap-2">
									<span className="truncate font-medium">{account.name}</span>
									{isActive && <span aria-hidden>✓</span>}
								</span>
								{subtitle && (
									<span className="truncate text-[11px] text-muted-foreground">{subtitle}</span>
								)}
							</button>
						);
					})}
				</MenuShell>
			)}
		</div>
	);
}
