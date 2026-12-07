export type McpSnippet = { title: string; location: string; text: string };

/** Pure config text generation shared by Settings and verification. */
export function mcpConfigSnippets(repo: string, node: string): McpSnippet[] {
	const script = `${repo.replace(/[\\/]$/, "")}/scripts/lh-mcp.mjs`;
	const config = { mcpServers: { learnharness: { command: node, args: [script] } } };
	const shell = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
	return [
		{ title: "Claude Desktop", location: "claude_desktop_config.json", text: JSON.stringify(config, null, 2) },
		{ title: "Claude Code", location: "Terminal", text: `claude mcp add learnharness -- ${shell(node)} ${shell(script)}` },
		{ title: "Gemini CLI", location: "~/.gemini/settings.json", text: JSON.stringify(config, null, 2) },
		{ title: "Codex", location: "~/.codex/config.toml", text: `[mcp_servers.learnharness]\ncommand = ${JSON.stringify(node)}\nargs = [${JSON.stringify(script)}]` },
	];
}

export const MCP_SOURCE_CHECKOUT_NOTICE = "The desktop app cannot run the MCP server script, so no runnable snippets are offered. "
	+ "Use a source checkout: run `npm ci`, then `npm run dev`, and open Settings → Integrations at http://localhost:3000. See docs/mcp-server.md.";

/**
 * What Settings can offer. The desktop app hosts the Next server under the
 * Electron binary (LH_DESKTOP_SERVER=1), which does not run stdio MCP without
 * ELECTRON_RUN_AS_NODE, and the packaged bundle does not ship the script.
 * Either way the panel shows the notice instead of a command that cannot run.
 */
export function integrationSnippets(input: { root: string; node: string; desktopServer: boolean; hasScript: boolean }):
	{ snippets: McpSnippet[]; unavailable: string | null } {
	if (input.desktopServer || !input.hasScript) return { snippets: [], unavailable: MCP_SOURCE_CHECKOUT_NOTICE };
	return { snippets: mcpConfigSnippets(input.root, input.node), unavailable: null };
}
