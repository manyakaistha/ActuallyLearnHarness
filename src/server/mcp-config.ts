import { ROOT } from "../../config.ts";
import { mcpConfigSnippets } from "../core/mcp-config.ts";

export function getMcpConfigSnippets() {
	return mcpConfigSnippets(ROOT, process.execPath);
}
