import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { resolveMcpDataDir } from "./data-location.ts";

export async function main() {
	const { values } = parseArgs({ options: { "data-dir": { type: "string" }, http: { type: "boolean" },
		port: { type: "string", default: "3333" }, help: { type: "boolean" } }, strict: true });
	if (values.help) {
		console.error("LearnHarness MCP: [--data-dir PATH] [--http --port 3333]\nHTTP requires LH_MCP_TOKEN (at least 32 characters). Read-only. Binds to 127.0.0.1.");
		return;
	}
	const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
	const location = resolveMcpDataDir(repo, values["data-dir"]);
	process.env.LH_DATA_DIR = location.dataDir;
	delete process.env.LH_DATA_CONFIG_FILE;
	delete process.env.LH_DEFAULT_DATA_DIR;
	delete process.env.LH_STARTUP_DATA_LOCATION;
	delete process.env.LH_DESKTOP_SERVER;
	console.error(`[mcp] data directory: ${location.dataDir}`);
	// Resolve and pin the directory BEFORE loading the app's configured adapters.
	const { createMcpServer } = await import("./server.ts");
	if (!values.http) {
		const server = createMcpServer(location.storeId);
		await server.connect(new StdioServerTransport());
		return;
	}
	const token = process.env.LH_MCP_TOKEN;
	if (!token || token.length < 32 || /\s/.test(token)) throw new Error("Set LH_MCP_TOKEN to at least 32 non-whitespace characters");
	const port = Number(values.port);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port");
	const active = new Set<ReturnType<typeof createMcpServer>>();
	const listener = http.createServer(async (request, response) => {
		const expected = Buffer.from(`Bearer ${token}`);
		const supplied = Buffer.from(request.headers.authorization ?? "");
		if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
			response.writeHead(401, { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" }).end(); return;
		}
		// No browser cross-origin access. HTTPS tunnels can preserve or rewrite Host.
		if (request.headers.origin) { response.writeHead(403).end(); return; }
		if (request.url !== "/mcp") { response.writeHead(404).end(); return; }
		if (request.method !== "POST") { response.writeHead(405, { Allow: "POST" }).end(); return; }
		const server = createMcpServer(location.storeId);
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		active.add(server);
		response.on("close", () => { active.delete(server); void server.close(); });
		try { await server.connect(transport); await transport.handleRequest(request, response); }
		catch (error) { console.error("[mcp] HTTP request failed", error); if (!response.headersSent) response.writeHead(500).end(); }
	});
	listener.requestTimeout = 30000;
	listener.headersTimeout = 10000;
	await new Promise<void>((resolve, reject) => { listener.once("error", reject); listener.listen(port, "127.0.0.1", resolve); });
	console.error(`[mcp] HTTP: http://127.0.0.1:${(listener.address() as { port: number }).port}/mcp`);
	const close = () => { for (const server of active) void server.close(); listener.close(); listener.closeAllConnections(); };
	process.once("SIGINT", close);
	process.once("SIGTERM", close);
}
