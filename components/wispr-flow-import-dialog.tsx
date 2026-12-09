"use client";

import { useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { HostDialog } from "@/components/host-dialog";
import { Button } from "@/components/ui/button";
import type { WisprFlowStatus, WisprFolder, WisprNoteSummary, WisprImportResult } from "@/src/core";

export async function wisprRequest<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
	const response = await fetch(url, { cache: "no-store", signal, ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
	const data = await response.json();
	if (!response.ok) throw new Error(data.error ?? "Could not reach Wispr Flow. Connect your account and try again.");
	return data as T;
}

export function WisprFlowImportDialog({ open, onClose, courseId, courseName, chatId, onImported }: {
	open: boolean; onClose: () => void; courseId?: string | null; courseName?: string | null; chatId?: string | null; onImported?: (result: WisprImportResult) => void;
}) {
	const [folders, setFolders] = useState<WisprFolder[]>([]);
	const [notes, setNotes] = useState<WisprNoteSummary[]>([]);
	const [folderId, setFolderId] = useState("");
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState<string[]>([]);
	const [selectedFolders, setSelectedFolders] = useState<string[]>([]);
	const [includeTranscript, setIncludeTranscript] = useState(true);
	const [connecting, setConnecting] = useState(false);
	const [unavailable, setUnavailable] = useState(false);
	const [loading, setLoading] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [result, setResult] = useState<WisprImportResult | null>(null);
	const [reload, setReload] = useState(0);
	useEffect(() => {
		if (!open) return;
		setSelected([]); setSelectedFolders([]); setResult(null); setFolderId(""); setQuery(""); setIncludeTranscript(true); setError(""); setConnecting(false); setReload(n => n + 1);
	}, [open]);
	useEffect(() => {
		if (!open || connecting) return;
		const controller = new AbortController();
		setLoading(true);
		const timer = window.setTimeout(() => {
			const params = new URLSearchParams({ action: "notes", limit: "50", ...(folderId ? { folderId } : {}), ...(query ? { query } : {}) });
			void Promise.all([
				wisprRequest<{ folders: WisprFolder[] }>("/api/integrations/wispr-flow/notes?action=folders", undefined, controller.signal),
				wisprRequest<{ notes: WisprNoteSummary[] }>(`/api/integrations/wispr-flow/notes?${params}`, undefined, controller.signal),
			]).then(([f, n]) => { if (!controller.signal.aborted) { setFolders(f.folders); setNotes(n.notes); setUnavailable(false); setError(""); } }).catch(e => { if (!controller.signal.aborted) { setUnavailable(true); setError(e.message); } }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
		}, query ? 300 : 0);
		return () => { window.clearTimeout(timer); controller.abort(); };
	}, [open, folderId, query, reload, connecting]);
	useEffect(() => {
		if (!open || !connecting) return;
		const controller = new AbortController();
		const timer = window.setInterval(() => {
			void wisprRequest<WisprFlowStatus>("/api/integrations/wispr-flow", undefined, controller.signal).then(status => {
				if (controller.signal.aborted) return;
				if (status.connected) { setConnecting(false); setReload(n => n + 1); }
				else if (!status.connecting) { setConnecting(false); setError(status.error ?? "Sign-in did not complete. Try connecting again."); }
			}).catch(e => { if (!controller.signal.aborted) setError(e.message); });
		}, 2000);
		return () => { controller.abort(); window.clearInterval(timer); };
	}, [open, connecting]);
	async function connect() {
		setBusy(true); setError("");
		try {
			const data = await wisprRequest<{ authorizationUrl: string; status: WisprFlowStatus }>("/api/integrations/wispr-flow", { action: "connect" });
			window.open(data.authorizationUrl, "_blank", "noopener,noreferrer"); setConnecting(!data.status.connected); if (data.status.connected) setReload(n => n + 1);
		} catch (e) { setError((e as Error).message); } finally { setBusy(false); }
	}
	async function importNotes() {
		if (!selected.length && !selectedFolders.length) return;
		setBusy(true); setError("");
		try {
			const imported = await wisprRequest<WisprImportResult>("/api/integrations/wispr-flow/notes", { noteIds: selected, ...(selectedFolders.length ? { folderIds: selectedFolders } : {}), includeTranscript, ...(courseId ? { courseId } : {}), ...(chatId ? { chatId } : {}) });
			setResult(imported); onImported?.(imported);
		} catch (e) { setError((e as Error).message); } finally { setBusy(false); }
	}
	const wholeFolder = selectedFolders.includes(folderId);
	const count = selected.length + selectedFolders.reduce((sum, id) => sum + (folders.find(f => f.id === id)?.noteCount ?? 0), 0);
	return <HostDialog open={open} onClose={() => { if (busy) return "blocked"; onClose(); return "closed"; }} aria-label="Import from Wispr Flow"
		backdropProps={{ className: "fixed inset-0 z-50 flex items-center justify-center bg-background/75 p-4 backdrop-blur-md" }}
		frame={<div className="max-h-[85dvh] w-[42rem] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-2xl" />}>
		<div className="flex flex-col gap-4"><div className="flex items-center justify-between gap-3"><h2 className="text-lg font-semibold">Import from Wispr Flow</h2><Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>Close</Button></div>
		<p className="text-xs text-muted-foreground">Saving to: {courseId ? courseName ?? courseId : "Global sources (sources/wispr-flow)"}</p>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{result ? <><p role="status">Imported {result.imported.length} notes.</p><ul className="space-y-2 text-sm">{result.imported.map(item => <li key={item.noteId}><strong>{item.title}</strong><span className="block break-all font-mono text-xs text-muted-foreground">{item.displayPath || item.filePath}</span></li>)}</ul>{result.errors.map((e, i) => <p key={i} className="text-xs text-error">{e.title ? `${e.title}: ` : ""}{e.message}</p>)}<Button onClick={onClose}>Done</Button></>
		: unavailable || connecting ? <div className="rounded-lg border border-dashed p-6 text-center"><p className="mb-3 text-sm text-muted-foreground">{connecting ? "Waiting for browser sign-in…" : "Connect Wispr Flow to choose notes and folders to import."}</p><Button disabled={busy || connecting} onClick={() => void connect()}>Connect Wispr Flow</Button></div>
		: <><div className="flex flex-wrap gap-2">{[{ id: "", name: "All notes" }, ...folders].map(folder => <Button key={folder.id} variant={folderId === folder.id ? "default" : "outline"} size="sm" disabled={busy} onClick={() => setFolderId(folder.id)}>{folder.name}{"noteCount" in folder && folder.noteCount !== undefined ? ` (${folder.noteCount})` : ""}</Button>)}</div>
		<input type="search" aria-label="Search Wispr Flow notes" placeholder="Search Wispr Flow notes by topic or title…" value={query} disabled={busy} onChange={e => setQuery(e.target.value)} className="rounded-lg border bg-background px-3 py-2 text-sm" />
		<div className="flex flex-wrap items-center gap-3 text-xs"><Button size="xs" variant="outline" disabled={busy || loading} onClick={() => setSelected(ids => [...new Set([...ids, ...notes.filter(n => !selectedFolders.includes(n.folderId ?? "")).map(n => n.id)])])}>Select all shown</Button><Button size="xs" variant="ghost" disabled={busy} onClick={() => { setSelected([]); setSelectedFolders([]); }}>Clear selection</Button>
		{folderId && <label className="flex items-center gap-2"><input type="checkbox" checked={wholeFolder} disabled={busy} onChange={e => { setSelectedFolders(ids => e.target.checked ? [...ids, folderId] : ids.filter(id => id !== folderId)); setSelected(ids => ids.filter(id => !notes.some(n => n.id === id && n.folderId === folderId))); }} />Select entire folder</label>}</div>
		<div className="max-h-72 space-y-2 overflow-y-auto" aria-busy={loading}>{loading ? <p className="text-sm text-muted-foreground">Loading notes…</p> : notes.length ? notes.map(note => <label key={note.id} className="flex gap-3 rounded-lg border border-border p-3 hover:bg-accent/40"><input type="checkbox" aria-label={note.title} checked={selected.includes(note.id) || selectedFolders.includes(note.folderId ?? "")} disabled={busy || selectedFolders.includes(note.folderId ?? "")} onChange={e => setSelected(ids => e.target.checked ? [...ids, note.id] : ids.filter(id => id !== note.id))} /><span className="min-w-0 text-sm"><span className="font-medium">{note.title}</span><span className="mt-1 block text-xs text-muted-foreground">{note.folderName && <span className="mr-2 rounded bg-muted px-1.5 py-0.5">{note.folderName}</span>}{(note.updatedAt ?? note.createdAt)?.slice(0, 10)}</span>{note.snippet && <span className="mt-1 block text-xs text-muted-foreground">{note.snippet}</span>}</span></label>) : <p className="text-sm text-muted-foreground">No notes found.</p>}</div>
		<label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={includeTranscript} disabled={busy} onChange={e => setIncludeTranscript(e.target.checked)} /><span>Include full transcripts<span className="block text-xs text-muted-foreground">Saves full transcripts as Markdown files in your LearnHarness source folder</span></span></label>
		<Button disabled={busy || (!selected.length && !selectedFolders.length)} onClick={() => void importNotes()}>{busy && <Loader2Icon className="size-4 animate-spin" />}{busy ? "Importing…" : `Import ${count || (selectedFolders.length ? "folder" : 0)} selected`}</Button></>}
		</div>
	</HostDialog>;
}
