/** Pure config text generation shared by Settings and verification. */
export function mcpConfigSnippets(repo: string, node: string) {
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
