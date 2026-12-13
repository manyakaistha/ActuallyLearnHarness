"use client";

import { ImagePresentation } from "@/components/artifacts/image-card";
import { ToolCallCard } from "@/components/artifacts/tool-call-card";
import { VisualOutputCard } from "@/components/artifacts/visual-card";
import type { ArtifactPartProps, EmbeddedVisualDetails } from "@/src/core";
import { useImageSnapshot } from "./use-image-snapshot";

function ProvenancePill() {
	return (
		<div className="flex items-center gap-2">
			<span
				data-testid="embedded-visual-provenance"
				className="inline-flex items-center rounded-md border border-border/60 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground"
			>
				From session
			</span>
		</div>
	);
}

function EmbeddedImageCard({
	image,
	caption,
}: {
	image: NonNullable<EmbeddedVisualDetails["image"]>;
	caption?: string;
}) {
	const snapshot = useImageSnapshot(image.snapshotId);
	if (!snapshot.image) {
		return (
			<div className="my-4" data-testid="embedded-visual-card">
				<ProvenancePill />
				<div className="mt-1 text-sm text-muted-foreground" role="status">
					{snapshot.failed ? "Image snapshot could not be loaded." : "Loading image…"}
				</div>
			</div>
		);
	}
	return (
		<div className="my-4" data-testid="embedded-visual-card">
			<ProvenancePill />
			<ImagePresentation
				image={{
					...snapshot.image,
					path: image.path,
					caption: caption ?? image.caption,
				}}
			/>
		</div>
	);
}

/**
 * Handout / notes embedded visual card (`embed_session_visual` tool):
 * renders a carried-over figure, animation, or snapshot image from another
 * session with a subtle "From session" provenance pill.
 */
export function EmbeddedVisualCard({ part }: ArtifactPartProps) {
	if (part.state !== "output-available") return <ToolCallCard part={part} />;
	const details = part.output as Partial<EmbeddedVisualDetails> | undefined;
	if (details?.kind === "visual" && details.visual) {
		return (
			<div className="my-4" data-testid="embedded-visual-card">
				<ProvenancePill />
				<VisualOutputCard
					output={{
						...details.visual,
						title: details.caption ?? details.visual.title,
					}}
				/>
			</div>
		);
	}
	if (details?.kind === "image" && details.image) {
		return <EmbeddedImageCard image={details.image} caption={details.caption} />;
	}
	return (
		<div className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
			Embedded visual could not be displayed.
		</div>
	);
}
