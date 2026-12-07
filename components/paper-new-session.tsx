"use client";

import { useCallback, useEffect, useState, type DragEvent } from "react";
import { AlertCircleIcon, CheckCircle2Icon, FileTextIcon, Loader2Icon, UploadIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { useNotifyHub } from "@/components/server-events";
import {
	isPdfFilename,
	PAPER_GOALS,
	parseClientArxivInput,
	type PaperEntry,
	type PaperGoal,
	type PaperStatus,
} from "@/src/core";

export type PaperSourceTab = "existing" | "upload" | "arxiv" | "source";

const MAX_PAPER_BYTES = 25 * 1024 * 1024;

export interface PaperDraftState {
	tab: PaperSourceTab;
	papers: readonly PaperEntry[];
	selectedPaperId: string;
	file: File | null;
	arxivInput: string;
	sourceId?: string;
	sourcePath?: string;
	sourceLabel?: string;
	goal: PaperGoal | "";
}

export function validatePaperDraftInput(state: Pick<PaperDraftState, "tab" | "papers" | "selectedPaperId" | "file" | "arxivInput" | "sourceId" | "sourcePath">):
	| { ok: true; arxivId?: string }
	| { ok: false; error: string } {
	if (state.tab === "existing") {
		if (!state.selectedPaperId || !state.papers.some((p) => p.id === state.selectedPaperId)) {
			return { ok: false, error: "Choose an existing paper, or upload a PDF / paste an arXiv ID." };
		}
		return { ok: true };
	}
	if (state.tab === "upload") {
		if (!state.file) return { ok: false, error: "Choose or drop a PDF file first." };
		if (state.file.type && state.file.type !== "application/pdf" && !isPdfFilename(state.file.name)) {
			return { ok: false, error: "Expected a PDF file (.pdf)." };
		}
		if (state.file.size > MAX_PAPER_BYTES) return { ok: false, error: "PDF is too large (max 25 MiB)." };
		return { ok: true };
	}
	if (state.tab === "arxiv") {
		const parsed = parseClientArxivInput(state.arxivInput);
		return parsed.ok ? { ok: true, arxivId: parsed.arxivId } : parsed;
	}
	if (!state.sourceId?.trim() && !state.sourcePath?.trim()) return { ok: false, error: "No imported PDF source selected." };
	return { ok: true };
}

export async function resolvePaperForSession(opts: {
	state: PaperDraftState;
	courseId?: string | null;
	fetchLike?: typeof fetch;
}): Promise<PaperEntry> {
	const fetchLike = opts.fetchLike ?? fetch;
	const check = validatePaperDraftInput(opts.state);
	if (!check.ok) throw new Error(check.error);

	if (opts.state.tab === "existing") {
		const found = opts.state.papers.find((p) => p.id === opts.state.selectedPaperId);
		if (!found) throw new Error("Selected paper is no longer available.");
		return found;
	}

	let res: Response;
	if (opts.state.tab === "upload") {
		const form = new FormData();
		form.append("file", opts.state.file!);
		res = await fetchLike("/api/papers", { method: "POST", body: form });
	} else if (opts.state.tab === "arxiv") {
		res = await fetchLike("/api/papers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ arxivId: check.arxivId }),
		});
	} else {
		res = await fetchLike("/api/papers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				...(opts.state.sourceId ? { sourceId: opts.state.sourceId } : { path: opts.state.sourcePath }),
				...(opts.courseId ? { courseId: opts.courseId } : {}),
			}),
		});
	}

	const data = (await res.json().catch(() => ({}))) as { paper?: PaperEntry; error?: string };
	if (!res.ok || !data.paper) {
		throw new Error(data.error || `Could not add paper (${res.status}).`);
	}
	return data.paper;
}

export function paperStatusLabel(status: PaperStatus): string {
	switch (status) {
		case "building":
			return "Building dossier";
		case "ready":
			return "Ready";
		case "partial":
			return "Partial";
		case "failed":
			return "Failed";
	}
}

export function PaperStatusBadge({ status, phase }: { status: PaperStatus; phase?: string }) {
	return (
		<span
			data-testid="paper-status-badge"
			data-status={status}
			className={cn(
				"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-ui text-[11px]",
				status === "ready" && "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
				status === "building" && "border-border bg-muted/60 text-foreground",
				status === "partial" && "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400",
				status === "failed" && "border-destructive/40 bg-destructive/10 text-destructive",
			)}
		>
			{status === "building" && <Loader2Icon className="size-3 animate-spin" aria-hidden />}
			{status === "ready" && <CheckCircle2Icon className="size-3" aria-hidden />}
			{(status === "partial" || status === "failed") && <AlertCircleIcon className="size-3" aria-hidden />}
			<span>{status === "building" && phase ? `Building · ${phase}` : paperStatusLabel(status)}</span>
		</span>
	);
}

/** Pure Paper-mode draft controls, exported for render tests. */
export function PaperDraftCard({
	state,
	loadingPapers = false,
	busy = false,
	error = "",
	activityPhase,
	onTabChange,
	onSelectPaper,
	onFileChange,
	onArxivChange,
	onGoalChange,
	onStart,
}: {
	state: PaperDraftState;
	loadingPapers?: boolean;
	busy?: boolean;
	error?: string;
	activityPhase?: string;
	onTabChange: (tab: PaperSourceTab) => void;
	onSelectPaper: (id: string) => void;
	onFileChange: (file: File | null) => void;
	onArxivChange: (value: string) => void;
	onGoalChange: (goal: PaperGoal | "") => void;
	onStart: () => void;
}) {
	const [dragOver, setDragOver] = useState(false);
	const selectedPaper = state.tab === "existing"
		? state.papers.find((p) => p.id === state.selectedPaperId)
		: undefined;

	const tabs: Array<{ id: PaperSourceTab; label: string }> = [
		...(state.sourceId || state.sourcePath ? [{ id: "source" as const, label: "Imported source" }] : []),
		{ id: "existing", label: "Existing" },
		{ id: "upload", label: "Upload PDF" },
		{ id: "arxiv", label: "arXiv" },
	];

	const handleDrop = (e: DragEvent<HTMLLabelElement>) => {
		e.preventDefault();
		e.stopPropagation();
		setDragOver(false);
		const dropped = e.dataTransfer.files?.[0] ?? null;
		if (dropped) onFileChange(dropped);
	};

	return (
		<div
			data-testid="paper-draft-card"
			className="pointer-events-auto mb-3 rounded-2xl border bg-card p-3.5 text-sm shadow-sm"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-1.5 font-ui text-xs font-medium uppercase tracking-wider text-muted-foreground">
					<FileTextIcon className="size-3.5" aria-hidden />
					<span>Research Paper</span>
				</div>
				<div className="flex flex-wrap gap-1" role="tablist" aria-label="Paper input source">
					{tabs.map((t) => (
						<button
							key={t.id}
							type="button"
							role="tab"
							aria-selected={state.tab === t.id}
							data-testid={`paper-source-tab-${t.id}`}
							disabled={busy}
							onClick={() => onTabChange(t.id)}
							className={cn(
								"rounded-full border px-2.5 py-0.5 font-ui text-xs transition-colors cursor-pointer",
								state.tab === t.id
									? "border-border bg-accent text-foreground"
									: "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
							)}
						>
							{t.label}
						</button>
					))}
				</div>
			</div>

			<div className="mt-3">
				{state.tab === "source" && (state.sourceId || state.sourcePath) && (
					<div
						data-testid="paper-prefilled-source"
						className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2 text-xs"
					>
						<span className="min-w-0 truncate font-medium text-foreground">
							{state.sourceLabel || state.sourcePath || state.sourceId}
						</span>
						<span className="shrink-0 font-ui text-[11px] text-muted-foreground">
							PDF source
						</span>
					</div>
				)}

				{state.tab === "existing" && (
					<div className="flex flex-col gap-1.5">
						{loadingPapers ? (
							<p className="flex items-center gap-1.5 py-2 text-xs text-muted-foreground">
								<Loader2Icon className="size-3.5 animate-spin" aria-hidden />
								Loading papers…
							</p>
						) : state.papers.length === 0 ? (
							<p data-testid="paper-empty-existing" className="py-2 text-xs text-muted-foreground">
								No papers added yet — upload a PDF or paste an arXiv link.
							</p>
						) : (
							<div
								role="radiogroup"
								aria-label="Existing papers"
								className="flex max-h-40 flex-col gap-1 overflow-y-auto pr-0.5"
							>
								{state.papers.map((paper) => {
									const selected = paper.id === state.selectedPaperId;
									return (
										<button
											key={paper.id}
											type="button"
											role="radio"
											aria-checked={selected}
											data-testid={`paper-existing-item-${paper.id}`}
											disabled={busy}
											onClick={() => onSelectPaper(paper.id)}
											className={cn(
												"flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer",
												selected
													? "border-primary/60 bg-accent text-foreground"
													: "border-border/60 bg-background/50 text-muted-foreground hover:bg-accent/50 hover:text-foreground",
											)}
										>
											<span className="min-w-0 flex-1 truncate font-medium text-foreground">
												{paper.title}
											</span>
											<span className="flex shrink-0 items-center gap-2">
												{paper.pageCount > 0 && (
													<span className="font-ui text-[11px] text-muted-foreground">
														{paper.pageCount} pp
													</span>
												)}
												<PaperStatusBadge
													status={paper.status}
													phase={selected ? activityPhase : undefined}
												/>
											</span>
										</button>
									);
								})}
							</div>
						)}
					</div>
				)}

				{state.tab === "upload" && (
					<label
						data-testid="paper-upload-dropzone"
						onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setDragOver(true); }}
						onDragLeave={(e) => { e.preventDefault(); e.stopPropagation(); setDragOver(false); }}
						onDrop={handleDrop}
						className={cn(
							"flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border border-dashed px-4 py-4 text-center text-xs transition-colors",
							dragOver ? "border-primary bg-accent/60" : "border-border/80 bg-background/40 hover:bg-accent/40",
						)}
					>
						<UploadIcon className="size-4 text-muted-foreground" aria-hidden />
						{state.file ? (
							<span className="font-medium text-foreground">
								{state.file.name} ({Math.max(1, Math.round(state.file.size / 1024))} KiB)
							</span>
						) : (
							<span className="text-muted-foreground">
								Drop a PDF here or click to choose a file (max 25 MiB)
							</span>
						)}
						<input
							type="file"
							accept=".pdf,application/pdf"
							data-testid="paper-file-input"
							disabled={busy}
							onChange={(e) => onFileChange(e.target.files?.[0] ?? null)}
							className="sr-only"
						/>
					</label>
				)}

				{state.tab === "arxiv" && (
					<div className="flex flex-col gap-1">
						<input
							type="text"
							value={state.arxivInput}
							onChange={(e) => onArxivChange(e.target.value)}
							placeholder="e.g. 1706.03762v7 or https://arxiv.org/abs/1706.03762"
							aria-label="arXiv ID or URL"
							data-testid="paper-arxiv-input"
							disabled={busy}
							className="h-9 w-full rounded-lg border border-border bg-background px-3 font-ui text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-ring"
						/>
						<span className="text-[11px] text-muted-foreground">
							Fetched server-side; dossier building starts immediately.
						</span>
					</div>
				)}
			</div>

			{selectedPaper && (selectedPaper.status === "building" || selectedPaper.status === "partial" || selectedPaper.status === "failed" || selectedPaper.notices.length > 0) && (
				<div data-testid="paper-draft-status" className="mt-2.5 flex flex-col gap-1 rounded-lg border border-border/60 bg-background/50 px-2.5 py-2 text-xs">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<span className="font-medium text-foreground">{selectedPaper.title}</span>
						<PaperStatusBadge status={selectedPaper.status} phase={activityPhase} />
					</div>
					{selectedPaper.status === "building" && (
						<p className="text-[11px] text-muted-foreground">
							Dossier is building — you can start the session right away.
						</p>
					)}
					{selectedPaper.notices.length > 0 && (
						<ul data-testid="paper-draft-notices" className="list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
							{selectedPaper.notices.map((n, i) => <li key={i}>{n}</li>)}
						</ul>
					)}
				</div>
			)}

			<div className="mt-3 flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Study goal (optional)">
					<span className="font-ui text-[11px] text-muted-foreground">Goal:</span>
					{(Object.keys(PAPER_GOALS) as PaperGoal[]).map((g) => {
						const active = state.goal === g;
						return (
							<button
								key={g}
								type="button"
								aria-pressed={active}
								data-testid={`paper-goal-${g}`}
								title={PAPER_GOALS[g].description}
								disabled={busy}
								onClick={() => onGoalChange(active ? "" : g)}
								className={cn(
									"rounded-full border px-2.5 py-0.5 font-ui text-[11px] transition-colors cursor-pointer",
									active
										? "border-primary bg-primary/15 text-foreground"
										: "border-border/70 text-muted-foreground hover:bg-accent hover:text-foreground",
								)}
							>
								{PAPER_GOALS[g].label}
							</button>
						);
					})}
				</div>

				<button
					type="button"
					data-testid="paper-start-button"
					disabled={busy}
					onClick={onStart}
					className="rounded-lg bg-primary px-3 py-1.5 font-ui text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 cursor-pointer"
				>
					{busy ? "Starting…" : "Start paper session"}
				</button>
			</div>

			{error && (
				<p role="alert" data-testid="paper-draft-error" className="mt-2 text-xs text-destructive">
					{error}
				</p>
			)}
		</div>
	);
}

/** Hook managing existing papers list + live dossier build status for NewSession Paper mode. */
export function usePaperDraft(opts: {
	active: boolean;
	initialSourceId?: string;
	initialSourcePath?: string;
	initialSourceLabel?: string;
}) {
	const hub = useNotifyHub();
	const [papers, setPapers] = useState<PaperEntry[]>([]);
	const [loadingPapers, setLoadingPapers] = useState(false);
	const [tab, setTab] = useState<PaperSourceTab>(opts.initialSourceId || opts.initialSourcePath ? "source" : "existing");
	useEffect(() => {
		if (opts.initialSourceId || opts.initialSourcePath) {
			setTab("source");
			setError("");
		}
	}, [opts.initialSourceId, opts.initialSourcePath]);
	const [selectedPaperId, setSelectedPaperId] = useState("");
	const [file, setFile] = useState<File | null>(null);
	const [arxivInput, setArxivInput] = useState("");
	const [goal, setGoal] = useState<PaperGoal | "">("");
	const [error, setError] = useState("");
	const [activityByPaper, setActivityByPaper] = useState<Record<string, string>>({});

	const loadPapers = useCallback(async () => {
		setLoadingPapers(true);
		try {
			const res = await fetch("/api/papers", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json()) as { papers?: PaperEntry[] };
			const list = data.papers ?? [];
			setPapers(list);
			setSelectedPaperId((prev) => (prev && list.some((p) => p.id === prev) ? prev : (list[0]?.id ?? "")));
		} catch {
			// transient fetch failure keeps prior list
		} finally {
			setLoadingPapers(false);
		}
	}, []);

	const loadActivity = useCallback(async () => {
		try {
			const res = await fetch("/api/activity", { cache: "no-store" });
			if (!res.ok) return;
			const data = (await res.json()) as { papers?: Array<{ paperId: string; phase: string }> };
			const next: Record<string, string> = {};
			for (const item of data.papers ?? []) next[item.paperId] = item.phase;
			setActivityByPaper(next);
		} catch {
			// ignore transient activity read errors
		}
	}, []);

	useEffect(() => {
		if (!opts.active) return;
		void loadPapers();
		void loadActivity();
	}, [opts.active, loadPapers, loadActivity]);

	useEffect(() => {
		if (!opts.active || !hub) return;
		const offPapers = hub.subscribe("papers-changed", (payload) => {
			if (payload.phase) {
				setActivityByPaper((prev) => ({ ...prev, [payload.paperId]: payload.phase! }));
			}
			if (!payload.phase || payload.phase === "ready" || payload.phase === "partial" || payload.phase === "failed") {
				void loadPapers();
			}
		});
		const offActivity = hub.subscribe("activity-changed", () => { void loadActivity(); });
		const offResync = hub.onResync(() => { void loadPapers(); void loadActivity(); });
		return () => { offPapers(); offActivity(); offResync(); };
	}, [opts.active, hub, loadPapers, loadActivity]);

	const state: PaperDraftState = {
		tab,
		papers,
		selectedPaperId,
		file,
		arxivInput,
		sourceId: opts.initialSourceId,
		sourcePath: opts.initialSourcePath,
		sourceLabel: opts.initialSourceLabel,
		goal,
	};

	const setTabClean = (next: PaperSourceTab) => { setTab(next); setError(""); };
	const setFileClean = (next: File | null) => { setFile(next); setError(""); };
	const setArxivClean = (next: string) => { setArxivInput(next); setError(""); };
	const setPaperClean = (next: string) => { setSelectedPaperId(next); setError(""); };

	return {
		state,
		loadingPapers,
		error,
		setError,
		activityPhase: selectedPaperId ? activityByPaper[selectedPaperId] : undefined,
		setTab: setTabClean,
		setSelectedPaperId: setPaperClean,
		setFile: setFileClean,
		setArxivInput: setArxivClean,
		setGoal,
	};
}
