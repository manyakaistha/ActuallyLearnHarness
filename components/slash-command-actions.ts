import { parseSlashCommand, type SlashContext } from "@/src/core";
import type { ChatInput } from "@/src/core";

export type SlashActions = {
	chatId: string;
	context: SlashContext;
	send: (input: ChatInput) => unknown;
	text: (text: string) => unknown;
	plan: () => unknown;
	progress: () => unknown;
	hint: () => unknown;
	side: (question: string) => unknown;
	start: (kind: "notes" | "practice") => unknown;
	exportMarkdown: () => unknown;
	think: (level: string) => unknown;
	rename: (title: string) => unknown;
	newSession: () => unknown;
	stop: () => unknown;
	retry: () => unknown;
	find: (text: string) => unknown;
	course: () => unknown;
	model: () => unknown;
	shortcuts: () => unknown;
	help: () => unknown;
	event: (name: string, detail: { chatId: string }) => unknown;
	notice: (text: string) => unknown;
};

/** Returns false only for literal text. A recognised command never leaks to the model. */
export function runSlashCommand(text: string, actions: SlashActions): boolean {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;
	const { command, args } = parsed;
	if (!command.available(actions.context)) { actions.notice(`/${command.name} is unavailable in the current session state.`); return true; }
	const learnerText: Record<string, string> = {
		skip: args ? `Skip ahead to ${args}.` : "Skip ahead to the next topic.",
		explain: args ? `Explain ${args} differently, using simpler language.` : "Explain that differently, using simpler language.",
		example: "Show me a worked example, step by step.",
		quiz: args ? `Quiz me now on ${args}.` : "Quiz me now on what we have covered.",
		recap: "Recap what we have covered so far, including the key ideas and gaps.",
	};
	const message = learnerText[command.name];
	if (message) { actions.text(message); return true; }
	switch (command.name) {
		case "plan": actions.plan(); break;
		case "progress": actions.progress(); break;
		case "next": if (actions.context.kind === "practice") actions.send({ type: "next" }); else actions.text("Continue to the next step in the lesson."); break;
		case "hint": if (actions.context.hasPendingQuestion) actions.hint(); else actions.text("Give me a hint for this without revealing the answer."); break;
		case "end": actions.event("lh:session-conclude", { chatId: actions.chatId }); break;
		case "handout": actions.event("lh:handout-open", { chatId: actions.chatId }); break;
		case "notes": case "practice": actions.start(command.name); break;
		case "export": actions.exportMarkdown(); break;
		case "side": actions.side(args); break;
		case "model": actions.model(); break;
		case "think": if (args) actions.think(args); else actions.notice("Use /think <level>: off, minimal, low, medium, high, xhigh, or max. The model may clamp unsupported levels."); break;
		case "rename": if (args) actions.rename(args); else actions.notice("Use /rename <title>."); break;
		case "new": actions.newSession(); break;
		case "stop": actions.stop(); break;
		case "retry": actions.retry(); break;
		case "find": actions.find(args); break;
		case "course": actions.course(); break;
		case "shortcuts": actions.shortcuts(); break;
		case "help": actions.help(); break;
	}
	return true;
}

/** Both normal text and escaped commands retain their original whitespace. */
export function slashLiteral(text: string): string { return text.startsWith("//") ? text.slice(1) : text; }
