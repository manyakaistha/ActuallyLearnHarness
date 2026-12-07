"use client";
import { useEffect, useState } from "react";
import { SettingsSection } from "./controls.tsx";

type Integration = { snippets: Array<{ title: string; location: string; text: string }>; unavailable: string | null };

export function IntegrationsSection() {
	const [integration, setIntegration] = useState<Integration | null>(null);
	const [error, setError] = useState(false);
	const [copied, setCopied] = useState<string | null>(null);
	useEffect(() => {
		const controller = new AbortController();
		fetch("/api/settings/integrations", { signal: controller.signal }).then(async response => {
			if (!response.ok) throw new Error("Config unavailable");
			const body = await response.json();
			setIntegration(body);
		}).catch(error => { if (error.name !== "AbortError") setError(true); });
		return () => controller.abort();
	}, []);
	return <SettingsSection title="Integrations" testid="section-integrations">
		<p className="text-xs text-muted-foreground">Connect an external agent to your courses, sessions, sources, and knowledge graph through the read-only MCP server. These snippets require this repository and its Node dependencies to remain installed.</p>
		{error ? <p role="alert">Could not load integration snippets.</p> : !integration ? <p>Loading snippets…</p> : integration.unavailable ? <p role="status" className="mt-5 text-sm">{integration.unavailable}</p> : integration.snippets.map(snippet => <div key={snippet.title} className="mt-5 space-y-2">
			<div className="flex items-center justify-between gap-2"><h3 className="text-sm font-medium">{snippet.title}</h3>
				<button type="button" className="rounded border px-2 py-1 text-xs" onClick={() => {
					void navigator.clipboard.writeText(snippet.text).then(() => setCopied(snippet.title)).catch(() => setCopied("Copy failed. Select the snippet manually."));
				}}>Copy {snippet.title}</button></div>
			<p className="text-xs text-muted-foreground">{snippet.location}</p>
			<pre className="overflow-x-auto rounded border bg-muted/30 p-3 text-xs select-text"><code>{snippet.text}</code></pre>
		</div>)}
		<p aria-live="polite" className="text-xs">{copied?.startsWith("Copy failed") ? copied : copied ? `${copied} copied` : ""}</p>
	</SettingsSection>;
}
