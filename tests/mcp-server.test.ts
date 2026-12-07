import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mcpConfigSnippets } from "../src/core/mcp-config.ts";

const script = path.resolve("scripts/lh-mcp.mjs");
const env = (root: string) => ({ ...Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined)),
	LH_DATA_DIR: root, LH_AUTH_FILE: path.join(root, "unused-auth.json"), LH_DATA_CONFIG_FILE: "", NODE_ENV: "test" as const });

function treeHash(root: string): string {
	const hash = createHash("sha256");
	function walk(dir: string) {
		for (const name of fs.readdirSync(dir).sort()) {
			const file = path.join(dir, name), stat = fs.lstatSync(file);
			hash.update(path.relative(root, file));
			if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file));
			else if (stat.isDirectory()) walk(file);
			else hash.update(fs.readFileSync(file));
		}
	}
	walk(root); return hash.digest("hex");
}

function fixture() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-mcp-test-")));
	fs.mkdirSync(path.join(root, "chats")); fs.mkdirSync(path.join(root, "graph"));
	const write = (file: string, value: unknown) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
	const result = (name: string, details: unknown, isError = false) => ({ id: `result_${name}`, role: "toolResult", toolName: name, toolCallId: `call_${name}`,
		content: [{ type: "text", text: "ok" }], details, isError, timestamp: 1 });
	const call = (name: string, args: unknown) => ({ id: `msg_${name}`, role: "assistant", content: [{ type: "toolCall", id: `call_${name}`, name, arguments: args }], timestamp: 1 });
	const base = { createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", version: 2 };
	write("chats/chat_teach.json", { ...base, id: "chat_teach", title: "Calculus", messages: [
		{ id: "u", role: "user", content: "Explain derivatives", timestamp: 1 },
		{ id: "a", role: "assistant", content: [{ type: "text", text: "Derivative slopes. " + "long transcript ".repeat(3000) + "data:image/png;base64,c2VjcmV0" }, { type: "image", mimeType: "image/png", data: "IMAGE_SECRET" }], timestamp: 1 },
		result("quiz", { questionText: "Slope?", correct: false, dontKnow: false, confidence: 90, note: "sign", answers: [{ index: 1, label: "2", correct: false }] }),
		result("explain", { questionText: "Explain", text: "rate", thinking: "a ratio" }),
		result("probe", { questionText: "Ready?", dontKnow: true }), result("recall", { questionText: "Recall?", dismissed: true }),
		result("ask_user_question", { questionText: "Topic?", answers: ["Calculus"], other: "Algebra", text: "both" }),
		call("problem", { statement: "Solve x+1=2", modelSolution: "x=1" }), result("problem", {}),
		call("conclude", { outcome: "solvedWithHints", verdict: "Correct after hint" }), result("conclude", {}),
		result("quiz", { questionText: "Failed result must be omitted" }, true),
	], imageSnapshots: { abc: { data: "IMAGE_SECRET", mimeType: "image/png" } } });
	write("chats/chat_notes.json", { ...base, id: "chat_notes", title: "Revision", kind: "notes", messages: [
		{ id: "n", role: "assistant", content: [{ type: "text", text: "Remember the chain rule." }], timestamp: 1 },
	] });
	write("auth.json", { token: "AUTH_SECRET" }); write("chatgpt-credentials.json", { token: "CREDENTIAL_SECRET" });
	// Even files misplaced inside chats must never be parsed as sessions.
	write("chats/auth.json", { ...base, id: "auth", title: "AUTH_SECRET", messages: [] });
	write("graph/courses.json", { version: 1, courses: [{ id: "course_math", name: "Math", includes: [], folders: [], createdAt: base.createdAt }],
		membership: { chat_teach: "course_math", chat_notes: "course_math", src_text: "course_math" }, folderFiles: {}, sessionFiles: {} });
	fs.writeFileSync(path.join(root, "source.md"), "Chain rule source.\n".repeat(2000));
	fs.symlinkSync(path.join(root, "auth.json"), path.join(root, "link.md"));
	write("graph/sources.json", Object.fromEntries([["src_text", "source.md"], ["src_auth", "auth.json"], ["src_credentials", "chatgpt-credentials.json"], ["src_link", "link.md"], ["src_traversal", "../auth.json"]].map(([id, file]) => [id, { id, filePath: path.join(root, file!), importedAt: base.createdAt }])));
	fs.writeFileSync(path.join(root, "graph/nodes.jsonl"), JSON.stringify({ id: "n_slope", name: "Derivative", statement: "A derivative is a slope", aliases: [], createdAt: base.createdAt, provenance: [{ chatId: "chat_teach", messageId: "a" }] }) + "\n");
	fs.writeFileSync(path.join(root, "graph/edges.jsonl"), "legacy must remain\n");
	return root;
}

type Page = { format: string; text: string; nextCursor: string | null; totalChars: number };
function output(result: Awaited<ReturnType<Client["callTool"]>>): Page {
	assert.ok(!result.isError, JSON.stringify(result));
	const block = (result.content as Array<{ type: string; text: string }>)[0]!;
	assert.equal(block.type, "text"); return JSON.parse(block.text);
}

test("stdio SDK client exercises every tool and resources without any data writes", { timeout: 120000 }, async () => {
	const root = fixture();
	const transport = new StdioClientTransport({ command: process.execPath, args: [script, "--data-dir", root], env: { ...env("/does-not-win"), LH_DATA_CONFIG_FILE: "/also-not-used" }, cwd: os.tmpdir(), stderr: "pipe" });
	let stderr = ""; transport.stderr?.on("data", data => { stderr += data; });
	const client = new Client({ name: "lh-e2e", version: "1" });
	const before = treeHash(root);
	try {
		await client.connect(transport);
		const tools = (await client.listTools()).tools;
		assert.equal(tools.length, 13);
		const args: Record<string, Record<string, unknown>> = {
			list_courses: {}, get_course: { id: "course_math" }, list_sessions: { course: "course_math", date: "2026-12-01", text: "derivative", limit: 5 },
			get_session: { id: "chat_teach" }, get_session_results: { id: "chat_teach" }, get_session_digest: { chatIds: ["chat_teach"] }, search_sessions: { text: "slopes" },
			list_sources: {}, read_source: { id: "src_text" }, graph_search: { text: "derivative" }, get_graph_node: { id: "n_slope" },
			list_notes: {}, get_note: { id: "chat_notes" },
		};
		for (const tool of tools) {
			let cursor: string | null = "0", joined = "";
			do {
				const page = output(await client.callTool({ name: tool.name, arguments: { ...args[tool.name], cursor, pageSize: 5000 } }));
				assert.ok(page.text.length <= 5000); joined += page.text; cursor = page.nextCursor;
				assert.equal(treeHash(root), before, `${tool.name} mutated the data dir`);
			} while (cursor);
			assert.doesNotMatch(joined, /AUTH_SECRET|CREDENTIAL_SECRET|IMAGE_SECRET|c2VjcmV0/);
			if (tool.name === "get_session") { assert.match(joined, /\[image\]/); assert.match(joined, /long transcript/); }
			if (tool.name === "get_session_results") {
				const results = JSON.parse(joined);
				assert.equal(results.length, 6); assert.equal(results[0].confidence, 90); assert.equal(results[0].correct, false);
				assert.equal(results[0].note, "sign"); assert.equal(results[2].dontKnow, true); assert.equal(results[3].dismissed, true);
				assert.equal(results[4].other, "Algebra"); assert.equal(results[5].outcome, "solvedWithHints"); assert.equal(results[5].modelSolution, "x=1");
			}
			console.log(`MCP ${tool.name}: OK, unchanged tree, ${joined.length} chars`);
		}
		const structured = output(await client.callTool({ name: "get_session", arguments: { id: "chat_teach", mode: "structured" } }));
		assert.equal(JSON.parse(structured.text).results.length, 6);
		const first = JSON.parse(output(await client.callTool({ name: "list_sessions", arguments: { limit: 1 } })).text);
		assert.equal(first.nextOffset, 1);
		const second = JSON.parse(output(await client.callTool({ name: "list_sessions", arguments: { limit: 1, offset: first.nextOffset } })).text);
		assert.notEqual(first.sessions[0].id, second.sessions[0].id);
		for (const id of ["../../auth.json", "src_auth", "src_credentials", "src_link", "src_traversal"]) {
			assert.equal((await client.callTool({ name: "read_source", arguments: { id } })).isError, true);
		}
		assert.equal((await client.callTool({ name: "get_session", arguments: { id: "auth" } })).isError, true);
		assert.equal((await client.callTool({ name: "get_note", arguments: { id: "chat_teach" } })).isError, true);
		for (const uri of ["learnharness://session/chat_teach", "learnharness://course/course_math"]) {
			const resource = await client.readResource({ uri });
			assert.ok(resource.contents.length); assert.doesNotMatch(JSON.stringify(resource), /AUTH_SECRET|IMAGE_SECRET/);
			const content = resource.contents[0]!;
			assert.ok("text" in content);
			const first = JSON.parse(content.text);
			if (first.nextCursor) {
				const next = await client.readResource({ uri: `${uri}?cursor=${first.nextCursor}` });
				const nextContent = next.contents[0]!;
				assert.ok("text" in nextContent);
				assert.notEqual(JSON.parse(nextContent.text).text, first.text);
			}
		}
		assert.equal(treeHash(root), before);
		assert.match(stderr, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		console.log("MCP resources: 2 OK; traversal/secrets/symlinks rejected; all read hashes identical");
	} catch (error) { console.error(stderr); throw error; } finally { await client.close(); fs.rmSync(root, { recursive: true }); }
});

test("HTTP SDK client requires bearer token and reads over Streamable HTTP", { timeout: 120000 }, async () => {
	const root = fixture(), token = "test-token-" + "a".repeat(32);
	const child = spawn(process.execPath, [script, "--http", "--port", "0"], { env: { ...env(root), LH_MCP_TOKEN: token }, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = ""; child.stdout.on("data", chunk => { stdout += chunk; });
	const client = new Client({ name: "http-e2e", version: "1" });
	try {
		const url = await new Promise<string>((resolve, reject) => {
			let text = "";
			child.stderr.on("data", chunk => { text += chunk; const match = text.match(/HTTP: (http:\/\/[^\s]+)/); if (match) resolve(match[1]!); });
			child.once("exit", code => reject(new Error(`server exited ${code}: ${text}`)));
		});
		assert.equal((await fetch(url, { method: "POST" })).status, 401);
		assert.equal((await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, Origin: "https://untrusted.example" } })).status, 403);
		await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
		assert.equal((await client.listTools()).tools.length, 13);
		assert.equal(JSON.parse(output(await client.callTool({ name: "list_courses", arguments: {} })).text)[0].name, "Math");
		assert.equal(stdout, ""); console.log("HTTP: unauthenticated 401; cross-origin 403; authenticated SDK read OK; stdout empty");
	} finally {
		await client.close(); const exited = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGTERM"); await exited;
		fs.rmSync(root, { recursive: true });
	}
});

test("configuration snippets preserve absolute paths and shell quoting", () => {
	const snippets = mcpConfigSnippets("/tmp/learn user's app", "/usr/local/bin/node");
	assert.equal(snippets.length, 4);
	assert.equal(JSON.parse(snippets[0]!.text).mcpServers.learnharness.args[0], "/tmp/learn user's app/scripts/lh-mcp.mjs");
	assert.match(snippets[1]!.text, /user'\\''s/);
	assert.match(snippets[3]!.text, /\[mcp_servers.learnharness\]/);
});

test("desktop pointer identity is checked read-only and a broken pointer fails closed", { timeout: 120000 }, async () => {
	const root = fixture();
	const home = path.join(root, "fixture-home");
	const appData = path.join(home, "AppData", "Roaming");
	const pointer = path.join(process.platform === "darwin" ? path.join(home, "Library", "Application Support") : process.platform === "win32" ? appData : path.join(home, ".config"), "LearnHarness", "data-location.json");
	fs.mkdirSync(path.dirname(pointer), { recursive: true });
	const storeId = randomUUID();
	fs.writeFileSync(path.join(root, ".learnharness-store-id"), storeId);
	fs.writeFileSync(pointer, JSON.stringify({ version: 2, dataDir: root, storeId }));
	const { LH_DATA_DIR: _unused, ...pointerEnv } = env(root);
	const client = new Client({ name: "pointer-e2e", version: "1" });
	const transport = new StdioClientTransport({ command: process.execPath, args: [script], env: { ...pointerEnv, HOME: home, USERPROFILE: home, APPDATA: appData }, stderr: "pipe" });
	const before = treeHash(root);
	try {
		await client.connect(transport);
		assert.equal(JSON.parse(output(await client.callTool({ name: "list_courses", arguments: {} })).text)[0].name, "Math");
		assert.equal(treeHash(root), before);
		// A drive/store swap after startup must also be refused on the next read.
		fs.writeFileSync(path.join(root, ".learnharness-store-id"), randomUUID());
		assert.equal((await client.callTool({ name: "list_courses", arguments: {} })).isError, true);
	} finally { await client.close(); }
	const broken = new Client({ name: "broken-pointer-e2e", version: "1" });
	const brokenTransport = new StdioClientTransport({ command: process.execPath, args: [script], env: { ...pointerEnv, HOME: home, USERPROFILE: home, APPDATA: appData }, stderr: "pipe" });
	try {
		await assert.rejects(broken.connect(brokenTransport));
		console.log("Desktop pointer: identity matched; reads unchanged; swapped identity refused during reads and startup");
	} finally { await broken.close(); fs.rmSync(root, { recursive: true }); }
});
