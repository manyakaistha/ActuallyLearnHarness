import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../../config.ts";
import { integrationSnippets } from "../core/mcp-config.ts";

export function getMcpConfigSnippets() {
	return integrationSnippets({
		root: ROOT,
		node: process.execPath,
		desktopServer: process.env.LH_DESKTOP_SERVER === "1",
		hasScript: fs.existsSync(path.join(ROOT, "scripts", "lh-mcp.mjs")),
	});
}
