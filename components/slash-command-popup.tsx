"use client";

import { useEffect, useId, useState, type KeyboardEvent, type RefObject } from "react";
import { MenuShell } from "./menu-shell";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { filterSlashCommands, type SlashCommand, type SlashContext } from "@/src/core";

export type SlashBinding = { context: SlashContext; submit: (text: string) => boolean };

/** Draft state stays beside the editor, so keystrokes never rerender Chat. */
export function useSlashSuggestions(value: string, onChange: (text: string) => void, binding?: SlashBinding) {
	const id = useId();
	const controller = useOptionalInteractionLayers();
	const [dismissed, setDismissed] = useState<string | null>(null);
	const [selection, setSelection] = useState({ query: "", index: 0 });
	useEffect(() => {
		if (dismissed !== null && !value.startsWith(dismissed)) setDismissed(null);
	}, [value, dismissed]);
	const commands = binding && dismissed !== value ? filterSlashCommands(value, binding.context) : [];
	const index = selection.query === value ? Math.min(selection.index, commands.length - 1) : 0;
	const open = commands.length > 0;
	const close = () => setDismissed(value);
	const choose = (command: SlashCommand, complete = false) => {
		// Argument commands complete first; a second Enter goes through submit.
		if (complete || command.argsHint) {
			const next = `/${command.name}${command.argsHint ? " " : ""}`;
			onChange(next);
			setDismissed(next);
		} else {
			close();
			binding!.submit(`/${command.name}`);
		}
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return false;
		if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
		if (!["ArrowDown", "ArrowUp", "Escape", "Enter", "Tab"].includes(event.key)) return false;
		event.preventDefault();
		event.stopPropagation();
		if (event.key === "Escape") { controller?.claimEscape(event); close(); }
		else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			setSelection({ query: value, index: (index + (event.key === "ArrowDown" ? 1 : commands.length - 1)) % commands.length });
		} else if (commands[index]) choose(commands[index], event.key === "Tab");
		return true;
	};
	return { id, commands, index, open, close, choose, onKeyDown,
		inputProps: { "aria-autocomplete": "list" as const, "aria-expanded": open, "aria-controls": open ? id : undefined, "aria-activedescendant": open ? `${id}-${commands[index]?.name}` : undefined } };
}

export function SlashCommandList({ id, commands, index, onChoose }: { id: string; commands: readonly SlashCommand[]; index: number; onChoose: (command: SlashCommand) => void }) {
	useEffect(() => { document.getElementById(`${id}-${commands[index]?.name}`)?.scrollIntoView?.({ block: "nearest" }); }, [id, commands, index]);
	return <div id={id} role="listbox" aria-label="Slash commands" className="flex flex-col gap-0.5">
		{commands.map((command, i) => <button key={command.name} id={`${id}-${command.name}`} type="button" role="option" aria-selected={i === index}
			onMouseDown={event => event.preventDefault()} onClick={() => onChoose(command)}
			className={`rounded-lg px-3 py-2 text-left text-xs ${i === index ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"}`}>
			<span className="font-mono">/{command.name} <span className="text-muted-foreground">{command.argsHint}</span></span>
			<span className="block text-muted-foreground">{command.description}</span>
		</button>)}
	</div>;
}

export function SlashCommandPopup({ suggestions, anchorRef }: { suggestions: ReturnType<typeof useSlashSuggestions>; anchorRef: RefObject<HTMLElement | null> }) {
	useEffect(() => {
		if (!suggestions.open) return;
		const outside = (event: PointerEvent) => {
			const target = event.target as Node;
			if (!anchorRef.current?.contains(target) && !document.getElementById(suggestions.id)?.contains(target) && !(target instanceof Element && target.closest('[data-testid="slash-command-popup"]'))) suggestions.close();
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [suggestions, anchorRef]);
	if (!suggestions.open) return null;
	return <MenuShell anchorRef={anchorRef} testid="slash-command-popup" preferredSide="up" align="left" focusOnOpen={false}
		onClose={() => { suggestions.close(); return "closed"; }} menuClass="w-80 max-w-[90vw] rounded-xl border bg-card p-1.5 shadow-xl">
		<SlashCommandList {...suggestions} onChoose={suggestions.choose} />
	</MenuShell>;
}
