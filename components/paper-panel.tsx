"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, FileTextIcon, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Hint } from "@/components/ui/hint";
import { renderKatexHtml } from "@/components/latex-glyph";
import { useNotifyHub } from "@/components/server-events";
import { InteractionLayerOwner, useInteractionLayer } from "@/components/interaction-layers";
import { PaperStatusBadge } from "@/components/paper-new-session";
import {
	coveredPaperItemIds,
	figureWalkthroughMessage,
	paperPageImageUrl,
	parseDossier,
	type Dossier,
	type PaperCoverageLike,
	type PaperEntry,
	type PaperIndex,
} from "@/src/core";

export type PaperPanelTab = "outline" | "figures" | "equations" | "claims";

export interface PaperPanelData {
	paper: PaperEntry;
	dossier: Dossier;
	index: PaperIndex | null;
	activityPhase?: string;
}

function renderSymbolHtml(sym: string): string {
	const cleaned = sym.trim().replace(/^\$\$?|\$\$?$/g, "");
	return renderKatexHtml(cleaned || sym, false);
}

/**
 * Read-only Paper dossier overlay mounted inside the chat session area,
 * mirroring PlanPopup / MermaidOverlay's session-scoped overlay shell.
 */
export function PaperPanel({
	paper,
	onClose,
	onWalkThroughFigure,
	coverage,
	initialTab = "outline",
	initialData,
}: {
	paper: { id: string; title: string };
	onClose: () => void;
	onWalkThroughFigure: (message: string) => void;
	/** Swap point for R2's paperCoverage; omit or pass null when unavailable. */
	coverage?: PaperCoverageLike | null;
	initialTab?: PaperPanelTab;
	/** Optional preloaded dossier/index for render tests. */
	initialData?: PaperPanelData;
}) {
	const rootRef = useRef<HTMLDivElement>(null);
	const layer = useInteractionLayer({
		kind: "view",
		enabled: true,
		rootRef,
		onClose: () => {
			onClose();
			return "closed";
		},
	});
	const hub = useNotifyHub();

	const [tab, setTab] = useState<PaperPanelTab>(initialTab);
	const [data, setData] = useState<PaperPanelData | null>(initialData ?? null);
	const [loading, setLoading] = useState(!initialData);
	const [loadError, setLoadError] = useState("");
	const [activityPhase, setActivityPhase] = useState<string | undefined>(initialData?.activityPhase);
	const [page, setPage] = useState(1);
	const [pageError, setPageError] = useState(false);

	const loadPaper = useCallback(async () => {
		try {
			const res = await fetch(`/api/papers/${encodeURIComponent(paper.id)}`, { cache: "no-store" });
			if (!res.ok) {
				const body = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(body.error || `Could not load paper (${res.status}).`);
			}
			const raw = (await res.json()) as {
				paper: PaperEntry;
				dossier: unknown;
				index?: PaperIndex | null;
			};
			const dossier = parseDossier(raw.dossier);
			setData({ paper: raw.paper, dossier, index: raw.index ?? null });
			setLoadError("");
			setPageError(false);
		} catch (err) {
			setLoadError(err instanceof Error ? err.message : String(err));
		} finally {
			setLoading(false);
		}
	}, [paper.id]);

	const loadActivity = useCallback(async () => {
		try {
			const res = await fetch("/api/activity", { cache: "no-store" });
			if (!res.ok) return;
			const feed = (await res.json()) as { papers?: Array<{ paperId: string; phase: string }> };
			const match = feed.papers?.find((item) => item.paperId === paper.id);
			setActivityPhase(match?.phase);
		} catch {
			// ignore transient activity read errors
		}
	}, [paper.id]);

	useEffect(() => {
		if (initialData) return;
		setLoading(true);
		void loadPaper();
		void loadActivity();
	}, [initialData, loadPaper, loadActivity]);

	useEffect(() => {
		if (!hub || initialData) return;
		const offPapers = hub.subscribe("papers-changed", (payload) => {
			if (payload.paperId !== paper.id) return;
			if (payload.phase) setActivityPhase(payload.phase);
			void loadPaper();
		});
		const offActivity = hub.subscribe("activity-changed", () => {
			void loadActivity();
		});
		const offResync = hub.onResync(() => {
			void loadPaper();
			void loadActivity();
		});
		return () => {
			offPapers();
			offActivity();
			offResync();
		};
	}, [hub, initialData, paper.id, loadPaper, loadActivity]);

	const dossier = data?.dossier;
	const index = data?.index ?? null;
	const pageCount = Math.max(
		index?.pageCount ?? 0,
		data?.paper.pageCount ?? 0,
		dossier?.figures.reduce((max, f) => Math.max(max, f.page), 0) ?? 0,
		1,
	);

	useEffect(() => {
		setPageError(false);
	}, [page, paper.id]);

	const jumpToPage = (targetPage: number) => {
		const bounded = Math.max(1, Math.min(pageCount, targetPage));
		setPageError(false);
		setPage(bounded);
	};

	const coveredClaimIds = useMemo(() => coveredPaperItemIds(coverage), [coverage]);

	const evidenceById = useMemo(() => {
		const map = new Map<string, string>();
		if (!dossier) return map;
		for (const exp of dossier.experiments) {
			map.set(exp.id, `${exp.metric}: ${exp.headlineNumbers} (p. ${exp.page})`);
		}
		for (const abl of dossier.ablations) {
			map.set(abl.id, `Ablation (${abl.removed}): ${abl.effect} (p. ${abl.page})`);
		}
		return map;
	}, [dossier]);

	const displayTitle = dossier?.meta.title || data?.paper.title || paper.title;
	const status = dossier?.status ?? data?.paper.status ?? "building";
	const notices = dossier?.notices ?? data?.paper.notices ?? [];

	const tabs: Array<{ id: PaperPanelTab; label: string; count?: number }> = [
		{ id: "outline", label: "Outline", count: index?.outline.length },
		{ id: "figures", label: "Figures", count: dossier?.figures.length },
		{ id: "equations", label: "Equations", count: dossier?.equations.length },
		{ id: "claims", label: "Claims", count: dossier?.claims.length },
	];

	return (
		<InteractionLayerOwner.Provider value={layer.id}>
			<div
				ref={rootRef}
				data-testid="paper-panel"
				className="pointer-events-auto absolute inset-0 z-40 flex flex-col bg-background/85 p-4 backdrop-blur-sm"
				style={{ zIndex: 100 + layer.order }}
				role="region"
				aria-label="Paper dossier"
			>
				<div className="mb-3 flex items-start gap-3 border-b border-border/70 pb-3">
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-center gap-2">
							<FileTextIcon className="size-4 shrink-0 text-primary" aria-hidden />
							<h2 className="truncate text-sm font-semibold text-foreground">{displayTitle}</h2>
							<PaperStatusBadge status={status} phase={activityPhase} />
						</div>
						<div
							data-testid="paper-progress-line"
							className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
						>
							<span>
								{status === "building"
									? activityPhase || "Building paper dossier…"
									: status === "ready"
										? "Dossier ready"
										: status === "partial"
											? "Dossier partially built"
											: "Dossier build failed"}
							</span>
							{(index?.pageCount ?? data?.paper.pageCount ?? 0) > 0 && (
								<span className="font-ui text-[11px]">
									{index?.pageCount ?? data?.paper.pageCount} pages
								</span>
							)}
							{dossier?.meta.arxivId && (
								<span className="font-ui text-[11px]">arXiv:{dossier.meta.arxivId}</span>
							)}
						</div>
						{notices.length > 0 && (
							<ul data-testid="paper-panel-notices" className="mt-1.5 list-disc space-y-0.5 pl-4 text-[11px] text-muted-foreground">
								{notices.map((notice, i) => (
									<li key={i}>{notice}</li>
								))}
							</ul>
						)}
					</div>
					<Hint label="Close" binding="escape" side="left">
						<button
							type="button"
							onClick={onClose}
							aria-label="Close paper panel"
							data-testid="paper-panel-close"
							className="ml-auto rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
						>
							<XIcon className="size-4" />
						</button>
					</Hint>
				</div>

				{loading ? (
					<div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
						Loading paper dossier…
					</div>
				) : loadError ? (
					<div role="alert" data-testid="paper-panel-error" className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
						{loadError}
					</div>
				) : (
					<div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_24rem]">
						<div className="flex min-h-0 flex-col rounded-xl border bg-card/90">
							<div
								role="tablist"
								aria-label="Paper dossier sections"
								data-testid="paper-tabs"
								className="flex shrink-0 flex-wrap gap-1 border-b border-border/70 px-3 py-2"
							>
								{tabs.map((t) => (
									<button
										key={t.id}
										type="button"
										role="tab"
										aria-selected={tab === t.id}
										data-testid={`paper-tab-${t.id}`}
										onClick={() => setTab(t.id)}
										className={cn(
											"flex items-center gap-1.5 rounded-full border px-3 py-1 font-ui text-xs transition-colors cursor-pointer",
											tab === t.id
												? "border-border bg-accent text-foreground"
												: "border-transparent text-muted-foreground hover:bg-accent/50 hover:text-foreground",
										)}
									>
										<span>{t.label}</span>
										{typeof t.count === "number" && (
											<span className="text-[11px] text-muted-foreground">{t.count}</span>
										)}
									</button>
								))}
							</div>

							<div className="min-h-0 flex-1 overflow-y-auto p-3.5">
								{tab === "outline" && (
									<div data-testid="paper-outline-tab" className="flex flex-col gap-3">
										{dossier?.insight && (
											<div className="rounded-lg border border-border/60 bg-background/60 p-3 text-xs">
												<div className="font-ui text-[11px] uppercase tracking-wider text-muted-foreground">
													Core insight
												</div>
												<p className="mt-1 text-foreground">{dossier.insight}</p>
											</div>
										)}
										{index?.outline && index.outline.length > 0 ? (
											<ul className="flex flex-col divide-y divide-border/50 rounded-lg border border-border/60">
												{index.outline.map((item, i) => (
													<li
														key={`${item.page}-${i}`}
														className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
													>
														<span
															className="min-w-0 truncate text-foreground"
															style={{ paddingLeft: `${Math.max(0, item.level - 1) * 12}px` }}
														>
															{item.heading}
														</span>
														<button
															type="button"
															data-testid={`paper-outline-page-${item.page}`}
															onClick={() => jumpToPage(item.page)}
															className="shrink-0 rounded border border-border/70 px-1.5 py-0.5 font-ui text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
														>
															p. {item.page}
														</button>
													</li>
												))}
											</ul>
										) : (
											<p className="text-xs text-muted-foreground">
												No outline headings extracted yet.
											</p>
										)}
									</div>
								)}

								{tab === "figures" && (
									<div data-testid="paper-figures-tab" className="flex flex-col gap-3">
										{dossier && dossier.figures.length > 0 ? (
											<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
												{dossier.figures.map((fig) => (
													<div
														key={fig.id}
														data-testid={`paper-figure-card-${fig.id}`}
														role="button"
														tabIndex={0}
														onClick={() => onWalkThroughFigure(figureWalkthroughMessage(fig.label))}
														onKeyDown={(e) => {
															if (e.key === "Enter" || e.key === " ") {
																e.preventDefault();
																onWalkThroughFigure(figureWalkthroughMessage(fig.label));
															}
														}}
														className="group flex cursor-pointer flex-col overflow-hidden rounded-xl border border-border/70 bg-background/60 text-left transition-colors hover:border-primary/60 hover:bg-accent/40"
													>
														<div className="relative h-40 w-full overflow-hidden border-b border-border/60 bg-white">
															{/* eslint-disable-next-line @next/next/no-img-element */}
															<img
																src={paperPageImageUrl(paper.id, fig.page)}
																alt={`${fig.label} (page ${fig.page})`}
																className="h-full w-full object-contain"
															/>
														</div>
														<div className="flex flex-1 flex-col gap-1 p-2.5 text-xs">
															<div className="flex items-center justify-between gap-2">
																<span className="font-medium text-foreground">
																	{fig.label}
																</span>
																<button
																	type="button"
																	onClick={(e) => {
																		e.stopPropagation();
																		jumpToPage(fig.page);
																	}}
																	className="rounded border border-border/70 px-1.5 py-0.5 font-ui text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
																>
																	p. {fig.page}
																</button>
															</div>
															<p className="line-clamp-2 text-[11px] text-muted-foreground">
																{fig.caption}
															</p>
															<span className="mt-auto pt-1 font-ui text-[11px] text-primary group-hover:underline">
																{figureWalkthroughMessage(fig.label)}
															</span>
														</div>
													</div>
												))}
											</div>
										) : (
											<p className="text-xs text-muted-foreground">
												No figures or tables extracted yet.
											</p>
										)}
									</div>
								)}

								{tab === "equations" && (
									<div data-testid="paper-equations-tab" className="flex flex-col gap-3">
										{dossier && dossier.equations.length > 0 ? (
											dossier.equations.map((eq) => (
												<div
													key={eq.id}
													data-testid={`paper-equation-${eq.id}`}
													className="rounded-xl border border-border/70 bg-background/60 p-3 text-xs"
												>
													<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
														<div className="flex items-center gap-2">
															<span className="font-ui font-medium text-foreground">
																{eq.id}
															</span>
															{eq.label && (
																<span className="text-muted-foreground">{eq.label}</span>
															)}
															<span className="rounded-full border border-border/70 px-1.5 py-0.5 font-ui text-[10px] uppercase text-muted-foreground">
																{eq.confidence}
															</span>
														</div>
														<button
															type="button"
															onClick={() => jumpToPage(eq.page)}
															className="rounded border border-border/70 px-1.5 py-0.5 font-ui text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
														>
															p. {eq.page}
														</button>
													</div>
													<div
														data-testid={`paper-equation-math-${eq.id}`}
														className="overflow-x-auto rounded-lg border border-border/50 bg-card px-3 py-2 text-foreground"
														dangerouslySetInnerHTML={{ __html: renderKatexHtml(eq.latex, true) }}
													/>
													<p className="mt-2 text-muted-foreground">{eq.role}</p>
													{eq.symbols.length > 0 && (
														<table className="mt-2 w-full border-collapse text-left text-[11px]">
															<thead>
																<tr className="border-b border-border/60 text-muted-foreground">
																	<th className="py-1 pr-2 font-ui font-medium">Symbol</th>
																	<th className="py-1 pr-2 font-ui font-medium">Meaning</th>
																	<th className="py-1 font-ui font-medium">Shape</th>
																</tr>
															</thead>
															<tbody>
																{eq.symbols.map((sym, idx) => (
																	<tr key={idx} className="border-b border-border/40 last:border-0">
																		<td
																			className="py-1 pr-2 align-top text-foreground"
																			dangerouslySetInnerHTML={{ __html: renderSymbolHtml(sym.sym) }}
																		/>
																		<td className="py-1 pr-2 align-top text-foreground">
																			{sym.meaning}
																		</td>
																		<td className="py-1 align-top font-ui text-muted-foreground">
																			{sym.shape ? (
																				<span dangerouslySetInnerHTML={{ __html: renderSymbolHtml(sym.shape) }} />
																			) : (
																				"—"
																			)}
																		</td>
																	</tr>
																))}
															</tbody>
														</table>
													)}
												</div>
											))
										) : (
											<p className="text-xs text-muted-foreground">
												No equations extracted yet.
											</p>
										)}
									</div>
								)}

								{tab === "claims" && (
									<div data-testid="paper-claims-tab" className="flex flex-col gap-2.5">
										{dossier && dossier.claims.length > 0 ? (
											dossier.claims.map((claim) => {
												const covered = coveredClaimIds.has(claim.id);
												return (
													<div
														key={claim.id}
														data-testid={`paper-claim-${claim.id}`}
														className="rounded-xl border border-border/70 bg-background/60 p-3 text-xs"
													>
														<div className="flex items-start justify-between gap-2">
															<div className="flex flex-wrap items-center gap-1.5">
																{covered && (
																	<span
																		data-testid={`claim-covered-${claim.id}`}
																		aria-label="Covered"
																		className="inline-flex size-4 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
																	>
																		<CheckIcon className="size-3" aria-hidden />
																	</span>
																)}
																<span className="font-ui font-medium text-foreground">
																	{claim.id}
																</span>
																<span className="rounded-full border border-border/70 px-1.5 py-0.5 font-ui text-[10px] uppercase text-muted-foreground">
																	{claim.kind}
																</span>
															</div>
															<button
																type="button"
																onClick={() => jumpToPage(claim.page)}
																className="shrink-0 rounded border border-border/70 px-1.5 py-0.5 font-ui text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
															>
																p. {claim.page}
															</button>
														</div>
														<p className="mt-1.5 text-foreground">{claim.text}</p>
														{claim.quote && (
															<blockquote className="mt-1.5 border-l-2 border-border pl-2 text-[11px] italic text-muted-foreground">
																{claim.quote}
															</blockquote>
														)}
														{claim.evidence.length > 0 && (
															<div className="mt-2 flex flex-wrap items-center gap-1.5">
																<span className="font-ui text-[11px] text-muted-foreground">
																	Evidence:
																</span>
																{claim.evidence.map((evId) => (
																	<span
																		key={evId}
																		title={evidenceById.get(evId)}
																		className="rounded border border-border/70 bg-card px-1.5 py-0.5 font-ui text-[11px] text-foreground"
																	>
																		{evId}
																	</span>
																))}
															</div>
														)}
													</div>
												);
											})
										) : (
											<p className="text-xs text-muted-foreground">
												No claims extracted yet.
											</p>
										)}
									</div>
								)}
							</div>
						</div>

						<div
							data-testid="paper-page-viewer"
							className="flex min-h-0 flex-col rounded-xl border bg-card/90 p-3"
						>
							<div className="mb-2 flex items-center justify-between gap-2">
								<span className="font-ui text-xs font-medium text-muted-foreground">
									Page viewer
								</span>
								<div className="flex items-center gap-1">
									<button
										type="button"
										data-testid="paper-page-prev"
										aria-label="Previous page"
										disabled={page <= 1}
										onClick={() => setPage((p) => Math.max(1, p - 1))}
										className="flex size-7 items-center justify-center rounded-md border border-border/70 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40 cursor-pointer"
									>
										<ChevronLeftIcon className="size-4" />
									</button>
									<span
										data-testid="paper-page-indicator"
										className="min-w-[5.5rem] text-center font-ui text-xs tabular-nums text-foreground"
									>
										{page} / {pageCount}
									</span>
									<button
										type="button"
										data-testid="paper-page-next"
										aria-label="Next page"
										disabled={page >= pageCount}
										onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
										className="flex size-7 items-center justify-center rounded-md border border-border/70 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40 cursor-pointer"
									>
										<ChevronRightIcon className="size-4" />
									</button>
								</div>
							</div>
							<div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-lg border border-border/60 bg-white p-2">
								{pageError ? (
									<span className="text-xs text-muted-foreground">
										Page {page} image not available yet.
									</span>
								) : (
									/* eslint-disable-next-line @next/next/no-img-element */
									<img
										key={`${paper.id}:${page}`}
										src={paperPageImageUrl(paper.id, page)}
										alt={`Paper page ${page}`}
										onError={() => setPageError(true)}
										className="max-h-full w-auto max-w-full object-contain"
									/>
								)}
							</div>
						</div>
					</div>
				)}
			</div>
		</InteractionLayerOwner.Provider>
	);
}
