"use client";
import { useEffect, useState } from "react";
import type { DataSyncStatus } from "@/src/core";
import { Button } from "@/components/ui/button";
import { SettingsRow, SettingsSection, Toggle } from "./controls.tsx";

export function syncToggleDisabled(disabled: boolean, enabled: boolean, remote: string): boolean {
	return disabled || (!enabled && !remote.trim());
}

export function SyncSettings() {
	const [status, setStatus] = useState<DataSyncStatus | null>(null);
	const [remote, setRemote] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	useEffect(() => {
		let alive = true;
		const load = async (initial = false) => {
			try {
				const response = await fetch("/api/settings/sync", { cache: "no-store" });
				const body = await response.json();
				if (!response.ok) throw new Error(body.error ?? "Could not load sync status");
				if (alive) { setStatus(body); if (initial) setRemote(body.remote); }
			} catch (err) { if (alive) setError((err as Error).message); }
		};
		void load(true);
		const timer = window.setInterval(() => void load(), 5000);
		return () => { alive = false; window.clearInterval(timer); };
	}, []);
	async function post(body: Record<string, unknown>) {
		setBusy(true); setError("");
		try {
			const response = await fetch("/api/settings/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
			const result = await response.json();
			if (!response.ok) throw new Error(result.error ?? "Sync failed");
			setStatus(result);
		} catch (err) { setError((err as Error).message); }
		finally { setBusy(false); }
	}
	const disabled = busy || !status || status.running;
	const lastSync = [status?.lastPull, status?.lastPush].filter((v): v is string => !!v).sort().at(-1);
	return <SettingsSection title="Sync" testid="section-sync" hint="Back up your learning data to your private git repository. Create the repository on GitHub first.">
		<label className="flex flex-col gap-1 text-xs" htmlFor="sync-remote">Remote URL
			<input id="sync-remote" value={remote} onChange={e => setRemote(e.target.value)} disabled={disabled} placeholder="git@github.com:you/learning-data.git" className="h-8 rounded-sm border border-border bg-background px-2 font-mono text-xs" />
		</label>
		{status?.enabled && remote.trim() !== status.remote && <Button size="xs" disabled={disabled || !remote.trim()} onClick={() => void post({ action: "configure", enabled: true, remote })}>Connect remote</Button>}
		<SettingsRow label="Enable sync" hint="Uses your existing git credentials. Learning data is private; choose a repository you trust.">
			<Toggle label="Enable sync" checked={status?.enabled ?? false} disabled={syncToggleDisabled(disabled, status?.enabled ?? false, remote)} onChange={enabled => void post({ action: "configure", enabled, ...(enabled ? { remote } : {}) })} />
		</SettingsRow>
		<SettingsRow label="Pull on startup">
			<Toggle label="Pull on startup" checked={status?.pullOnStartup ?? true} disabled={disabled} onChange={pullOnStartup => void post({ action: "configure", pullOnStartup })} />
		</SettingsRow>
		<SettingsRow label="Push automatically" hint="After two minutes without a data change, while idle, and when the desktop app quits.">
			<Toggle label="Push automatically" checked={status?.pushAutomatically ?? true} disabled={disabled} onChange={pushAutomatically => void post({ action: "configure", pushAutomatically })} />
		</SettingsRow>
		<SettingsRow label="Sync now" hint={status ? `${status.running ? "Syncing" : status.enabled ? "Enabled" : "Disabled"} · ${status.branch ?? "No branch"} · ${status.ahead} ahead, ${status.behind} behind · ${status.dirtyCount} changed` : "Loading…"}>
			<Button size="xs" variant="outline" disabled={disabled || !status?.enabled} onClick={() => void post({ action: "sync" })}>{busy ? "Working…" : "Sync now"}</Button>
		</SettingsRow>
		<p className="text-xs text-muted-foreground">Last sync: {lastSync ? new Date(lastSync).toLocaleString() : "Never"}</p>
		{(error || status?.lastError) && <p role="alert" className="text-xs text-error">{error || status?.lastError}</p>}
		{!!status?.notices.length && <div className="text-xs"><p>Conflict copies to review:</p><ul className="mt-1 space-y-2">{status.notices.map(n => <li key={n.copy}>
			<a className="underline" href={`/api/settings/sync?conflict=${encodeURIComponent(n.copy)}`} target="_blank" rel="noreferrer">{n.copy}</a><p className="text-muted-foreground">{n.message}</p>
		</li>)}</ul></div>}
	</SettingsSection>;
}
