"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { WisprFlowImportDialog, wisprRequest } from "@/components/wispr-flow-import-dialog";
import { DEFAULT_WISPR_FLOW_MCP_URL, type WisprFlowStatus } from "@/src/core";
import { CommitInput, SettingsGroup, SettingsRow } from "./controls.tsx";

export function WisprFlowSection() {
	const [status, setStatus] = useState<WisprFlowStatus | null>(null);
	const [serverUrl, setServerUrl] = useState(DEFAULT_WISPR_FLOW_MCP_URL);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [browse, setBrowse] = useState(false);
	useEffect(() => {
		const controller = new AbortController();
		void wisprRequest<WisprFlowStatus>("/api/integrations/wispr-flow", undefined, controller.signal).then(s => { if (!controller.signal.aborted) { setStatus(s); setServerUrl(s.serverUrl); } }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
		return () => controller.abort();
	}, []);
	useEffect(() => {
		if (!status?.connecting) return;
		const controller = new AbortController();
		const timer = window.setInterval(() => { void wisprRequest<WisprFlowStatus>("/api/integrations/wispr-flow", undefined, controller.signal).then(s => { if (!controller.signal.aborted) setStatus(s); }).catch(e => { if (!controller.signal.aborted) setError(e.message); }); }, 2000);
		return () => { controller.abort(); window.clearInterval(timer); };
	}, [status?.connecting]);
	async function action(action: "connect" | "disconnect" | "test") {
		setBusy(true); setError("");
		try {
			const data = await wisprRequest<{ status: WisprFlowStatus; authorizationUrl?: string }>("/api/integrations/wispr-flow", { action, ...(action === "connect" ? { serverUrl } : {}) });
			setStatus(data.status);
			if (data.authorizationUrl) window.open(data.authorizationUrl, "_blank", "noopener,noreferrer");
		} catch (e) { setError((e as Error).message); } finally { setBusy(false); }
	}
	return <SettingsGroup label="Wispr Flow MCP" testid="wispr-flow-group">
		<SettingsRow label="Status"><span role="status" className="text-xs text-muted-foreground">{status?.connected ? `Connected · ${status.tools.length} tools` : status?.connecting ? "Waiting for browser sign-in…" : "Not connected"}</span></SettingsRow>
		{(error || status?.error) && <p role="alert" className="text-xs text-error">{error || status?.error}</p>}
		<SettingsRow label="Notes & transcripts" hint="Choose the notes or folders you want to save as sources."><div className="flex flex-wrap gap-1.5">{status?.connected ? <><Button size="xs" variant="outline" disabled={busy} onClick={() => setBrowse(true)}>Browse & import notes…</Button><Button size="xs" variant="outline" disabled={busy} onClick={() => void action("test")}>Test</Button><Button size="xs" variant="outline" disabled={busy} onClick={() => void action("disconnect")}>Disconnect</Button></> : <Button size="xs" variant="outline" disabled={busy || status?.connecting} onClick={() => void action("connect")}>Connect Wispr Flow</Button>}</div></SettingsRow>
		<details><summary className="cursor-pointer text-xs text-muted-foreground">Advanced</summary><SettingsRow label="Server URL"><CommitInput ariaLabel="Wispr Flow server URL" value={serverUrl} disabled={busy || status?.connecting || status?.connected} onCommit={value => { setServerUrl(value || DEFAULT_WISPR_FLOW_MCP_URL); return true; }} /></SettingsRow></details>
		<WisprFlowImportDialog open={browse} onClose={() => setBrowse(false)} />
	</SettingsGroup>;
}
