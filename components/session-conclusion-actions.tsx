"use client";

export interface SessionConclusionActionsProps {
	concluded?: boolean;
	disabled?: boolean;
	onEnd?: () => void;
	onReopen?: () => void;
	onHandout?: () => void;
}
export function SessionConclusionActions({ concluded, disabled, onEnd, onReopen, onHandout }: SessionConclusionActionsProps) {
	return <div className="flex items-center gap-3 text-xs">
		{concluded ? <><span className="text-muted-foreground">Session complete</span>{onReopen && <button type="button" disabled={disabled} className="text-primary disabled:opacity-50" onClick={onReopen}>Reopen</button>}{onHandout && <button type="button" className="text-primary" onClick={onHandout}>Make handout</button>}</> : onEnd && <button type="button" disabled={disabled} className="text-primary disabled:opacity-50" onClick={onEnd}>End session</button>}
	</div>;
}
