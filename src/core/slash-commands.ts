/** Slash commands are recognised only at the beginning of a composer draft. */
export type SlashContext = {
 kind: "teach" | "practice" | "notes";
 busy: boolean;
 hasPlan: boolean;
 hasPendingQuestion: boolean;
 nextReady: boolean;
 retryable: boolean;
 concluded?: boolean;
 isNotes?: boolean;
 canSend?: boolean;
 hasSideContext?: boolean;
 coursesLoaded?: boolean;
};
export type SlashCommand = {
 name: string;
 aliases: readonly string[];
 argsHint: string;
 description: string;
 category: string;
 available: (context: SlashContext) => boolean;
};
const always = () => true;
const idle = (c: SlashContext) => !c.busy && !c.hasPendingQuestion && !c.concluded && c.canSend !== false;
const row = (name: string, argsHint: string, description: string, category: string, available: SlashCommand["available"] = always, aliases: string[] = []): SlashCommand => ({ name, aliases, argsHint, description, category, available });
export const SLASH_COMMANDS: readonly SlashCommand[] = [
 row("plan", "", "Show the lesson plan", "Session", c => c.hasPlan),
 row("progress", "", "Show session progress", "Session"),
 row("next", "", "Continue to the next action", "Learn", c => idle(c) && (c.kind === "teach" || (c.kind === "practice" && c.nextReady))),
 row("skip", "[topic]", "Skip ahead to a topic", "Learn", idle),
 row("hint", "", "Ask for a hint without the answer", "Learn", c => c.hasPendingQuestion || idle(c)),
 row("explain", "[topic]", "Ask for a different explanation", "Learn", idle),
 row("example", "", "Ask for a worked example", "Learn", idle),
 row("quiz", "[topic]", "Ask for a quiz", "Learn", idle),
 row("recap", "", "Recap what we have covered", "Learn", idle),
 row("end", "", "Conclude this session", "Session", c => idle(c) && c.kind === "teach"),
 row("handout", "", "Open a handout", "Session"),
 row("notes", "", "Start Quick Notes in this course", "Session", c => c.coursesLoaded !== false),
 row("practice", "", "Start practice in this course", "Session", c => c.coursesLoaded !== false),
 row("export", "", "Export Markdown", "Session"),
 row("side", "[question]", "Open a side conversation", "Session", c => c.hasSideContext !== false),
 row("model", "", "Choose a model", "Settings"),
 row("think", "<level>", "Set the thinking level", "Settings"),
 row("rename", "<title>", "Rename this session", "Session"),
 row("new", "", "Start a new session", "Session"),
 row("stop", "", "Stop the current turn", "Session", c => c.busy),
 row("retry", "", "Retry the failed turn", "Session", c => c.retryable),
 row("find", "[text]", "Find in this session", "Navigation"),
 row("course", "", "Choose a course", "Navigation"),
 row("shortcuts", "", "Show keyboard shortcuts", "Navigation"),
 row("help", "", "Show slash commands", "Navigation", always, ["commands"]),
];
export function parseSlashCommand(text: string): { command: SlashCommand; args: string } | null {
 if (!text.startsWith("/") || text.startsWith("//")) return null;
 const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
 if (!match) return null;
 const name = match[1]!.toLowerCase();
 const command = SLASH_COMMANDS.find(c => c.name === name || c.aliases.includes(name));
 return command ? { command, args: (match[2] ?? "").trim() } : null;
}
export function filterSlashCommands(text: string, context: SlashContext): SlashCommand[] {
 if (!text.startsWith("/") || text.startsWith("//") || /\s/.test(text)) return [];
 const query = text.slice(1).toLowerCase();
 return SLASH_COMMANDS.filter(c => c.available(context) && [c.name, ...c.aliases].some(name => name.startsWith(query)));
}
