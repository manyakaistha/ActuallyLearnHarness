"use client";

import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, Code2Icon, CopyIcon, DownloadIcon, MaximizeIcon, RotateCcwIcon } from "lucide-react";
import { ChatActionsContext } from "@/components/chat";
import { InvertDiscIcon } from "@/components/artifacts/invert-disc";
import { Toggle } from "@/components/settings/controls";
import { useAppearance } from "@/components/settings/appearance";
import { useSessionMermaid } from "@/components/session-overlay";
import { downloadFile, slugFilename } from "@/components/artifacts/download";
import { DispatchCard, showsToolDispatch } from "@/components/artifacts/dispatch-card";
import { SvgImage } from "@/components/artifacts/svg-image";
import {
	embedLearnerImage,
	isThemeAwareVisual,
	LIGHT_VISUAL_PALETTE,
	paletteFromTheme,
	resolveThemeSvg,
	type ArtifactPartProps,
	type VisualMediaAsset,
	type VisualResult,
	type VisualThemePalette,
} from "@/src/core";
import { useImageSnapshot } from "./use-image-snapshot";

/**
 * Visual artifact card (W6 → ack protocol): the tool part's output is the
 * dispatch ack, so the tool-call box is the DispatchCard (live status via
 * the chat view's jobs feed). The visual itself renders from the steer message
 * (sub-agent result delivery) via VisualOutputCard.
 *
 * SVG figures use an isolated SVG image document so generated markup and its
 * styles never join the app's DOM. Theme-aware SVGs resolve semantic `--lh-*`
 * tokens against the active LearnHarness theme before display and download.
 * Animated Python illustrations (Matplotlib/Manim) render as video/GIF with
 * speed, replay, download, and collapsible Python source inspection.
 */

const PLAYBACK_SPEEDS = [0.5, 1, 1.5, 2] as const;

/** The svg root's DECLARED width in px, when there is one — the natural
 *  size the card displays at instead of stretching to full width (owner,
 *  2026-10-07). %, em, "auto", or a missing attribute → null (the caller
 *  falls back to full-width). Pure. */
export function svgNaturalWidth(svg: string): number | null {
	const m = /<svg\b[^>]*?\bwidth\s*=\s*["']([^"']+)["'][^>]*>/i.exec(svg);
	if (!m) return null;
	const value = m[1]!.trim();
	const px = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(value);
	if (!px) return null;
	const n = Number.parseFloat(px[1]!);
	return Number.isFinite(n) && n > 0 ? n : null;
}

/** Live semantic visual palette derived from AppearanceProvider (with safe fallback). */
function useVisualPalette(): VisualThemePalette {
	const { activeTheme, colors, appearance } = useAppearance();
	return useMemo(() => {
		if (!activeTheme) return LIGHT_VISUAL_PALETTE;
		return paletteFromTheme(activeTheme, {
			background: appearance.background,
			colors,
		});
	}, [activeTheme, appearance.background, colors]);
}

function useCopiedFlag(durationMs = 1500): [boolean, () => void] {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => () => {
		if (timerRef.current) clearTimeout(timerRef.current);
	}, []);
	const trigger = () => {
		setCopied(true);
		if (timerRef.current) clearTimeout(timerRef.current);
		timerRef.current = setTimeout(() => setCopied(false), durationMs);
	};
	return [copied, trigger];
}

function copyText(text: string, onCopied: () => void): void {
	if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
	void navigator.clipboard.writeText(text).then(onCopied).catch(() => {});
}

function VisualPill({ children, testId }: { children: string; testId?: string }) {
	return (
		<span
			data-testid={testId}
			className="inline-flex shrink-0 items-center rounded-md border border-border/60 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground"
		>
			{children}
		</span>
	);
}

function SourceCodePanel({
	code,
	label,
}: {
	code: string;
	label: string;
}) {
	const [copied, markCopied] = useCopiedFlag();
	return (
		<div
			className="mt-2 overflow-hidden rounded-xl border border-border/60 bg-card/80"
			data-testid="visual-source-panel"
		>
			<div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5">
				<span className="text-[11px] font-medium text-muted-foreground">{label}</span>
				<button
					type="button"
					aria-label="Copy source code"
					title={copied ? "Copied!" : "Copy source code"}
					onClick={() => copyText(code, markCopied)}
					data-testid="visual-source-copy"
					className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					{copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
					<span>{copied ? "Copied" : "Copy"}</span>
				</button>
			</div>
			<pre className="max-h-80 overflow-auto p-3 font-mono text-xs leading-relaxed text-foreground">
				<code>{code}</code>
			</pre>
		</div>
	);
}

function mediaExtension(mimeType: VisualMediaAsset["mimeType"]): string {
	if (mimeType === "image/gif") return "gif";
	if (mimeType === "video/webm") return "webm";
	return "mp4";
}

function AnimationOutputCard({
	media,
	title,
	sourceCode,
}: {
	media: VisualMediaAsset;
	title?: string;
	sourceCode?: string;
}) {
	const [showSource, setShowSource] = useState(false);
	const [playbackRate, setPlaybackRate] = useState<number>(1);
	const videoRef = useRef<HTMLVideoElement | null>(null);

	useEffect(() => {
		if (videoRef.current) videoRef.current.playbackRate = playbackRate;
	}, [playbackRate]);

	const mediaUrl = `/api/visual-media/${encodeURIComponent(media.file)}`;
	const posterUrl = media.posterFile ? `/api/visual-media/${encodeURIComponent(media.posterFile)}` : undefined;
	const isGif = media.mimeType === "image/gif";
	const engineLabel = media.engine === "manim" ? "Manim" : "Matplotlib";
	const displayTitle = title ?? "Animated illustration";
	const downloadName = title ? `${slugFilename(title)}.${mediaExtension(media.mimeType)}` : media.file;
	const pythonSource = media.sourceCode ?? sourceCode;

	const cycleSpeed = () => {
		const idx = PLAYBACK_SPEEDS.indexOf(playbackRate as (typeof PLAYBACK_SPEEDS)[number]);
		const next = PLAYBACK_SPEEDS[(idx + 1) % PLAYBACK_SPEEDS.length] ?? 1;
		setPlaybackRate(next);
		if (videoRef.current) videoRef.current.playbackRate = next;
	};

	const replay = () => {
		const el = videoRef.current;
		if (!el) return;
		el.currentTime = 0;
		void el.play?.()?.catch?.(() => {});
	};

	return (
		<div className="my-4 w-full" data-testid="visual-card">
			<div
				className="overflow-hidden rounded-xl border border-border/60 bg-card/60"
				data-testid="visual-animation"
			>
				{isGif ? (
					/* Animated media served by /api/visual-media; no Next image optimization. */
					/* eslint-disable-next-line @next/next/no-img-element */
					<img
						src={mediaUrl}
						alt={displayTitle}
						className="block h-auto max-h-[65vh] w-full object-contain"
						draggable={false}
					/>
				) : (
					<video
						ref={videoRef}
						src={mediaUrl}
						poster={posterUrl}
						controls
						loop
						playsInline
						muted
						autoPlay
						className="block h-auto max-h-[65vh] w-full bg-card"
					/>
				)}
			</div>
			<div className="mt-2 flex flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<span className="truncate text-xs font-medium text-foreground">{displayTitle}</span>
					<VisualPill testId="visual-engine">{engineLabel}</VisualPill>
				</div>
				<div className="flex items-center gap-1.5">
					{!isGif && (
						<>
							<button
								type="button"
								aria-label={`Playback speed ${playbackRate}x`}
								title="Cycle playback speed"
								onClick={cycleSpeed}
								data-testid="visual-speed"
								className="rounded-md px-1.5 py-1 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								{playbackRate}×
							</button>
							<button
								type="button"
								aria-label="Replay animation"
								title="Replay"
								onClick={replay}
								data-testid="visual-replay"
								className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								<RotateCcwIcon className="size-3.5" />
							</button>
						</>
					)}
					{pythonSource && (
						<button
							type="button"
							aria-label="Toggle Python source code"
							aria-expanded={showSource}
							title="Python source"
							onClick={() => setShowSource((v) => !v)}
							data-testid="visual-source-toggle"
							className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<Code2Icon className="size-3.5" />
						</button>
					)}
					<a
						href={mediaUrl}
						download={downloadName}
						aria-label="Download animation"
						title="Download"
						data-testid="visual-download"
						className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<DownloadIcon className="size-3.5" />
					</a>
				</div>
			</div>
			{showSource && pythonSource && <SourceCodePanel code={pythonSource} label="Python source" />}
		</div>
	);
}

export function VisualCard({ part }: ArtifactPartProps) {
	if (!showsToolDispatch(part)) return null;
	return <DispatchCard toolCallId={part.toolCallId} kind="visual" />;
}

/** The figure itself — exported: the steer card renders the delivered artifact. */
export function VisualOutputCard({
	output,
	messageId,
	initialInverted = false,
}: {
	output: unknown;
	messageId?: string;
	initialInverted?: boolean;
}) {
	const result = output as VisualResult | undefined;
	const snapshot = useImageSnapshot(result?.image?.snapshotId);
	const overlay = useSessionMermaid();
	const actions = useContext(ChatActionsContext);
	const palette = useVisualPalette();

	// Brightness inversion (owner, 2026-10-07): the switch state PERSISTS on
	// the steer record (details.ui.inverted) — seeded here, written through
	// the silent artifact-ui route on toggle; without a chat page (tests,
	// previews) it stays local-only. The toggled state also feeds the
	// fullscreen overlay (openFigure).
	const [inverted, setInverted] = useState(initialInverted);
	const [copiedSvg, markCopiedSvg] = useCopiedFlag();
	const [showSource, setShowSource] = useState(false);

	const rawSvg = typeof result?.svg === "string" ? result.svg : "";
	const svg = result?.image && snapshot.image ? embedLearnerImage(rawSvg, snapshot.image) : rawSvg;
	const hasMedia = Boolean(result && typeof result.media?.file === "string" && result.media.file.length > 0);
	const hasSvg = Boolean(result && typeof result.svg === "string" && result.svg.length > 0);
	const themeAware = Boolean(result && !hasMedia && hasSvg && isThemeAwareVisual(result));
	const displaySvg = useMemo(
		() => (themeAware && svg ? resolveThemeSvg(svg, palette) : svg),
		[themeAware, svg, palette],
	);

	const toggleInverted = (next: boolean) => {
		setInverted(next);
		if (!actions?.chatId || !messageId) return;
		void fetch(`/api/chats/${actions.chatId}/artifact-ui`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ input: { messageId, inverted: next } }),
		}).catch(() => {});
	};

	if (!result || (typeof result.svg !== "string" && !hasMedia)) {
		return (
			<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
				Figure completed, but the result could not be displayed.
			</div>
		);
	}

	const failed = !hasSvg && !hasMedia;
	if (failed) {
		return (
			<div className="rounded-xl border bg-card p-4 text-card-foreground" data-testid="visual-card-failed">
				<div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
					Figure
					<span className="rounded bg-error/15 px-1.5 py-0.5 text-error">failed</span>
				</div>
				<p className="mt-2 text-sm text-muted-foreground">{result.notes ?? "The figure could not be drawn."}</p>
			</div>
		);
	}

	if (hasMedia && result.media) {
		return (
			<AnimationOutputCard
				media={result.media}
				title={result.title}
				sourceCode={result.sourceCode}
			/>
		);
	}

	if (result.image && !snapshot.image) {
		return (
			<div className="my-4 text-sm text-muted-foreground" role="status">
				{snapshot.failed ? "Image snapshot could not be loaded." : "Loading image…"}
			</div>
		);
	}

	const natural = svgNaturalWidth(result.svg);

	if (themeAware) {
		const downloadName = result.title ? `${slugFilename(result.title)}.svg` : "figure.svg";
		const badgeLabel = result.generator === "matplotlib" ? "Matplotlib SVG" : "Vector SVG";
		return (
			<div
				className={natural !== null ? "my-4 mx-auto w-fit max-w-full" : "my-4 w-full"}
				data-testid="visual-card"
			>
				<div
					className={
						natural !== null
							? "w-fit max-w-full overflow-hidden rounded-xl border border-border/60 bg-card/60 p-2"
							: "w-full overflow-hidden rounded-xl border border-border/60 bg-card/60 p-2"
					}
					data-testid="visual-svg"
				>
					<SvgImage
						svg={displaySvg}
						width={natural ?? undefined}
						className={natural !== null ? "block h-auto max-w-full" : "block h-auto w-full"}
					/>
				</div>
				<div className="mt-2 flex flex-wrap items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-2">
						<span className="truncate text-xs font-medium text-foreground">{result.title ?? "Figure"}</span>
						<VisualPill testId="visual-badge">{badgeLabel}</VisualPill>
					</div>
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							aria-label="Copy SVG"
							title={copiedSvg ? "Copied!" : "Copy SVG"}
							onClick={() => copyText(displaySvg, markCopiedSvg)}
							data-testid="visual-copy-svg"
							className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							{copiedSvg ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
						</button>
						<button
							type="button"
							aria-label="Download figure as SVG"
							title="Download as SVG"
							onClick={() => downloadFile(downloadName, displaySvg, "image/svg+xml")}
							data-testid="visual-download"
							className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<DownloadIcon className="size-3.5" />
						</button>
						{result.sourceCode && (
							<button
								type="button"
								aria-label="Toggle source code"
								aria-expanded={showSource}
								title="Source code"
								onClick={() => setShowSource((v) => !v)}
								data-testid="visual-source-toggle"
								className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								<Code2Icon className="size-3.5" />
							</button>
						)}
						{overlay && (
							<button
								type="button"
								aria-label="Open figure fullscreen"
								title="Open fullscreen"
								onClick={() => overlay.openFigure(displaySvg, false, { themed: true })}
								data-testid="visual-open"
								className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
							>
								<MaximizeIcon className="size-3.5" />
							</button>
						)}
					</div>
				</div>
				{showSource && result.sourceCode && (
					<SourceCodePanel code={result.sourceCode} label="Source code" />
				)}
			</div>
		);
	}

	// An annotated learner image (issue #363) is a photo: inverting it
	// shows a negative, so it never inverts and shows no switch.
	const invertible = result.image === undefined;
	const shownInverted = invertible && inverted;
	return (
		/* NO CARD CHROME (owner round, 2026-10-07): the figure is document
		   material — no border, no padding box. Image first, then the CAPTION
		   ROW below: "Figure" left, the controls right, both edges following
		   the IMAGE's own width (the wrapper carries the natural-sizing law,
		   so the row hugs a centered narrow figure, not the column). */
		<div
			className={
				!invertible || natural !== null
					? "my-4 mx-auto w-fit max-w-full"
					: "my-4 w-full"
			}
			data-testid="visual-card"
		>
			{/* Ordinary figures keep their natural-width/full-width sizing law.
			   Learner-image annotations use intrinsic auto sizing with a 60vh cap;
			   width and height shrink together, with no cropping or enlargement.
			   The invert filter rides the bg-white holder, so the backing flips
			   white→black together with the strokes; transparent areas ARE the
			   backing. */}
			<div
				className={
					!invertible || natural !== null
						? "w-fit max-w-full overflow-hidden rounded-lg bg-white"
						: "w-full overflow-hidden rounded-lg bg-white"
				}
				style={{ filter: shownInverted ? "invert(1) hue-rotate(180deg)" : undefined }}
				data-testid="visual-svg"
			>
				<SvgImage
					svg={svg}
					width={natural ?? undefined}
					className={
						!invertible
							? "block h-auto w-auto max-h-[60vh] max-w-full"
							: natural !== null ? "block h-auto max-w-full" : "block h-auto w-full"
					}
				/>
			</div>
			<div className={
				!invertible
					? "mt-2 flex w-0 min-w-full flex-wrap items-center justify-between gap-2"
					: "mt-2 flex items-center justify-between gap-2"
			}>
				<div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
					{result.title ?? "Figure"}
				</div>
				<div className={!invertible ? "ml-auto flex items-center gap-1.5" : "flex items-center gap-1.5"}>
					{/* The invert affordance (owner round, 2026-10-07): the disc IS
					    the half-filled contrast circle; the tooltip names it. */}
					{invertible && (
						<Toggle
							checked={inverted}
							onChange={toggleInverted}
							label="Invert figure brightness"
							title="Invert colors"
							discIcon={<InvertDiscIcon className="size-3" />}
						/>
					)}
					<button
						type="button"
						aria-label="Download figure as SVG"
						title="Download as SVG"
						onClick={() => downloadFile("figure.svg", svg, "image/svg+xml")}
						data-testid="visual-download"
						className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
					>
						<DownloadIcon className="size-3.5" />
					</button>
					{overlay && (
						<button
							type="button"
							aria-label="Open figure fullscreen"
							title="Open fullscreen"
							onClick={() => overlay.openFigure(svg, shownInverted)}
							data-testid="visual-open"
							className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<MaximizeIcon className="size-3.5" />
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
