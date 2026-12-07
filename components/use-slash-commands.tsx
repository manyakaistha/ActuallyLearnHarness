"use client";

import { useEffect, useRef, useState } from "react";
import { HostDialog } from "./host-dialog";
import { SessionStarter } from "./start-session";
import { notifySettingsSaved } from "./settings-signal";
import { runSlashCommand, slashLiteral, type SlashActions } from "./slash-command-actions";
import { parseSlashCommand, SLASH_COMMANDS, type SlashContext } from "@/src/core";
import type { ChatSettings } from "@/src/core";

type Options = Pick<SlashActions, "chatId" | "context" | "send" | "text" | "plan" | "hint" | "side" | "rename" | "stop" | "retry"> & {
	courseId: string | null;
	title: string;
	clear: () => void;
	restore: (text: string) => void;
	navigate: (href: string) => void;
};

export function useSlashCommands(options: Options) {
	const [help, setHelp] = useState(false);
	const [notice, setNotice] = useState("");
	const [pending, setPending] = useState<{ text: string }>();
	const unknownHinted = useRef(false);
	const starter = useRef(new SessionStarter());
	const latest = useRef(options);
	latest.current = options;
	const event = (name: string, detail?: unknown) => { window.dispatchEvent(new CustomEvent(name, { detail })); };
	// Run after the popup has unmounted. Existing shortcuts reject actions
	// while a foreground menu owns focus; dispatching during its click loses them.
	useEffect(() => {
		if (!pending) return;
		setPending(undefined);
		const current = latest.current;
		const actions: SlashActions = {
			...current, notice: setNotice, event,
			text: async text => {
				const accepted = await current.text(text);
				if (accepted === false) { current.restore(pending.text); return; }
				if (!parseSlashCommand(pending.text) && !pending.text.startsWith("//") && !unknownHinted.current) {
					unknownHinted.current = true;
					setNotice("Unknown slash command sent as text. Use /help to see commands, or // to send a literal /.");
				}
			},
			progress: () => event("lh:session-progress-open", { chatId: current.chatId }),
			start: async kind => {
				try {
					const href = await starter.current.start({ kind, courseId: current.courseId, title: kind === "notes" ? `Quick notes on ${current.title}` : `Practice ${current.title}` }, fetch);
					current.navigate(href);
				} catch { setNotice("Could not start the session. Try again."); }
			},
			exportMarkdown: () => {
				const link = document.createElement("a");
				link.href = `/api/chats/${encodeURIComponent(current.chatId)}/markdown`;
				link.download = "";
				link.click();
			},
			think: async level => {
				const normalized = level.trim().toLowerCase();
				if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(normalized)) { setNotice("Unknown thinking level. Use off, minimal, low, medium, high, xhigh, or max."); return; }
				try {
					const encodedId = encodeURIComponent(current.chatId);
					const record = await fetch(`/api/chats/${encodedId}`);
					if (!record.ok) throw new Error();
					const body = await record.json() as { settings?: ChatSettings };
					const response = await fetch(`/api/chats/${encodedId}/settings`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body.settings, thinkingLevel: normalized }) });
					if (!response.ok) throw new Error();
					const stored = await response.json() as { settings: ChatSettings };
					notifySettingsSaved("models");
					setNotice(`Thinking level: ${stored.settings.thinkingLevel ?? "off"}.`);
				} catch { setNotice("Could not set the thinking level. Try again."); }
			},
			newSession: () => current.navigate("/chat/new"),
			find: text => event("lh:kbd-find", text ? { text } : undefined),
			course: () => event("lh:course-picker-open"),
			model: () => event("lh:kbd-open-model-picker"),
			shortcuts: () => event("lh:kbd-cheat-sheet"),
			help: () => setHelp(true),
		};
		if (!runSlashCommand(pending.text, actions)) void actions.text(slashLiteral(pending.text));
	}, [pending]);
	const submit = (text: string) => {
		if (!text.startsWith("/")) return false;
		options.clear();
		setPending({ text });
		return true;
	};
	return { context: options.context as SlashContext, submit,
		ui: <>
			{notice && <div role="status" className="flex items-center gap-2 px-4 py-1 text-xs text-muted-foreground"><span>{notice}</span><button type="button" aria-label="Dismiss command hint" onClick={() => setNotice("")}>×</button></div>}
			<HostDialog open={help} onClose={() => { setHelp(false); return "closed"; }} aria-label="Slash command help"
				backdropProps={{ className: "fixed inset-0 z-50 flex items-center justify-center bg-black/50" }}
				frame={<div className="max-h-[80vh] w-full max-w-lg overflow-auto rounded-xl border bg-card p-5 shadow-xl" />}>
				<h2 className="mb-3 text-sm font-medium">Slash commands</h2>
				<p className="mb-3 text-xs text-muted-foreground">Type / in the composer. Arrow keys select, Enter runs, Tab completes, and Esc closes. Commands unavailable in this session are hidden.</p>
				{SLASH_COMMANDS.map(command => <div key={command.name} className="mb-2 text-xs"><code>/{command.name} {command.argsHint}</code><span className="block text-muted-foreground">{command.description}{command.available(options.context) ? "" : " (unavailable now)"}</span></div>)}
			</HostDialog>
		</> };
}
