"use client";
import { useEffect, useId, useState } from "react";
import type { SessionProgress as Progress } from "@/src/core";

import { SessionConclusionActions, type SessionConclusionActionsProps } from "./session-conclusion-actions";

export function SessionProgress({ progress, onSkip, chatId, ...actions }: { chatId?: string; progress: Progress; onSkip?: (title: string) => void } & SessionConclusionActionsProps) {
	const detailsId = useId();
	const [open, setOpen] = useState(false);
	useEffect(() => {
		const show = (event: Event) => { if ((event as CustomEvent).detail?.chatId === chatId) setOpen(true); };
		window.addEventListener("lh:session-progress-open", show);
		return () => window.removeEventListener("lh:session-progress-open", show);
	}, [chatId]);
	return <div className="relative z-20 shrink-0 border-b border-border/50 bg-background px-4 py-1.5" data-testid="session-progress">
		<button type="button" aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(!open)} onKeyDown={e => { if (e.key === "Escape") setOpen(false); }} className="flex w-full items-center gap-3 text-left text-xs text-muted-foreground">
			<span className="min-w-0 flex-1 truncate">{progress.label}</span>
			<span role="progressbar" aria-label="Session coverage" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent} aria-valuetext={progress.percent === undefined ? "Coverage unavailable" : `${progress.percent}%`} className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-muted">
				<span className="block h-full rounded-full bg-primary transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${progress.percent ?? 0}%` }} />
			</span>
			<span aria-hidden>{open ? "▴" : "▾"}</span>
		</button>
		<SessionConclusionActions {...actions} />
		{open && <div id={detailsId} onKeyDown={e => { if (e.key === "Escape") setOpen(false); }} className="absolute inset-x-4 top-full max-h-64 overflow-auto rounded-b-lg border border-border bg-background p-3 shadow-lg">
			{!progress.total && <p className="text-xs text-muted-foreground">The plan will appear as the session takes shape.</p>}
			{progress.sections.map(section => <div key={section.id} className="flex items-center gap-2 py-1 text-xs">
				<span className="w-20 shrink-0 text-muted-foreground">{section.state === "covered" ? "Covered" : section.state === "skipped" ? "Skipped" : section.state === "current" ? "In progress" : "Remaining"}</span>
				<button type="button" disabled={!section.messageId} className="min-w-0 flex-1 truncate text-left disabled:cursor-default" onClick={() => { document.getElementById(`progress-${section.messageId}`)?.scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "center" }); setOpen(false); }}>{section.title}</button>
				{section.state === "remaining" && onSkip && <button type="button" className="shrink-0 text-primary" onClick={() => { onSkip(section.title); setOpen(false); }}>Skip ahead</button>}
			</div>)}
		</div>}
	</div>;
}
