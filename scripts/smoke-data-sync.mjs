/** Real HTTP smoke: two isolated Next dev apps and one local bare git remote.
 * Run: node scripts/smoke-data-sync.mjs. Add --quick to skip the idle-timer wait.
 * Keeps logs under a fresh temp root. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sync-http-"));
const remote = path.join(root, "remote.git");
fs.mkdirSync(remote);
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git(remote, "init", "--bare", "-b", "main");
const running = new Set();
const remoteUrl = pathToFileURL(remote).href;
const apps = ["a", "b"].map((name, index) => {
	const project = path.join(root, `${name}-app`), data = path.join(root, `${name}-data`), profile = path.join(root, `${name}-profile`);
	const skip = new Set([".git", ".next", "node_modules", "data", "dist", "auth.json", "data-location.json", "data-sync.json", "chatgpt-credentials.json", "github-copilot-credentials.json", "xai-credentials.json"]);
	fs.cpSync(source, project, { recursive: true, filter: file => {
		const relative = path.relative(source, file);
		const segments = relative.split(path.sep);
		return !skip.has(segments[0]) && !segments.some(segment => ["node_modules", ".next", ".git"].includes(segment) || segment.startsWith(".env"));
	} });
	execFileSync("cp", ["-al", path.join(source, "node_modules"), path.join(project, "node_modules")]);
	for (const plugin of fs.readdirSync(path.join(source, "plugins"))) {
		const dependencies = path.join(source, "plugins", plugin, "node_modules");
		if (fs.existsSync(dependencies)) execFileSync("cp", ["-al", dependencies, path.join(project, "plugins", plugin, "node_modules")]);
	}
	fs.mkdirSync(data); fs.mkdirSync(profile);
	git(data, "init", "-b", "main");
	git(data, "config", "user.name", "LearnHarness HTTP Smoke");
	git(data, "config", "user.email", "smoke@example.invalid");
	return { name, project, data, profile, port: 3000 + index };
});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function request(app, route, body) {
	const response = await fetch(`http://localhost:${app.port}${route}`, { ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(90_000) });
	const text = await response.text();
	if (!response.ok) throw new Error(`${app.name} ${route}: HTTP ${response.status} ${text}`);
	return JSON.parse(text);
}
async function start(app) {
	const log = fs.openSync(path.join(root, `${app.name}-server.log`), "a");
	const env = { ...process.env, LH_DATA_DIR: app.data, LH_AUTH_FILE: path.join(app.profile, "auth.json"), LH_SYNC_CONFIG_FILE: path.join(app.profile, "data-sync.json") };
	delete env.LH_DATA_CONFIG_FILE; delete env.LH_DEFAULT_DATA_DIR; delete env.LH_STARTUP_DATA_LOCATION; delete env.LH_DESKTOP_SERVER; delete env.LH_DESKTOP_API_SECRET;
	const child = spawn("npm", ["run", "dev", "--", "--port", String(app.port)], { cwd: app.project, env, stdio: ["ignore", log, log], detached: true });
	fs.closeSync(log);
	app.child = child; running.add(app);
	for (let tries = 0; tries < 150; tries++) {
		if (child.exitCode !== null) throw new Error(`${app.name} exited: inspect ${root}/${app.name}-server.log`);
		try { await request(app, "/api/settings/sync"); return; } catch { await pause(1000); }
	}
	throw new Error(`${app.name} did not start`);
}
async function stop(app) {
	if (!app.child || !running.has(app)) return;
	if (app.child.exitCode !== null || app.child.signalCode !== null) { running.delete(app); return; }
	const child = app.child;
	const exited = once(child, "exit");
	process.kill(-child.pid, "SIGTERM");
	await Promise.race([exited, pause(5000).then(() => { if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL"); })]);
	running.delete(app);
}
try {
	console.log(`E2E artifacts: ${root}`);
	const [a, b] = apps;
	await start(a);
	console.log("A enable:", JSON.stringify(await request(a, "/api/settings/sync", { action: "configure", enabled: true, remote: remoteUrl })));
	await start(b);
	console.log("B enable:", JSON.stringify(await request(b, "/api/settings/sync", { action: "configure", enabled: true, remote: remoteUrl })));
	await stop(b);
	const created = await request(a, "/api/courses", { action: "create", name: "Git sync HTTP E2E course" });
	console.log("A POST /api/courses:", JSON.stringify(created));
	console.log("A sync:", JSON.stringify(await request(a, "/api/settings/sync", { action: "sync" })));
	await start(b);
	let actual;
	for (let tries = 0; tries < 30; tries++) {
		actual = await request(b, "/api/courses");
		if (actual.courses.some(course => course.name === "Git sync HTTP E2E course")) break;
		await pause(1000);
	}
	assert.ok(actual.courses.some(course => course.name === "Git sync HTTP E2E course"), "startup pull must bring A's course to B");
	console.log("B GET /api/courses after restart:", JSON.stringify(actual));
	console.log("B status:", JSON.stringify(await request(b, "/api/settings/sync")));
	for (const app of apps) assert.equal(fs.existsSync(path.join(app.data, ".git/MERGE_HEAD")), false);
	console.log("PASS: course created through A HTTP API appeared in B after startup pull; no pending merges.");
	if (!process.argv.includes("--quick")) {
		await request(a, "/api/courses", { action: "create", name: "Automatic push course" });
		let automatic = false;
		for (let tries = 0; tries < 90; tries++) {
			await pause(2000);
			try { automatic = JSON.parse(git(remote, "show", "main:graph/courses.json")).courses.some(c => c.name === "Automatic push course"); } catch { /* No remote sidecar yet. */ }
			if (automatic) break;
		}
		assert.ok(automatic, "two-minute idle push must publish the course without Sync now");
		console.log("PASS: automatic push published a course after the real idle debounce.");
	}
	await request(a, "/api/courses", { action: "create", name: "Quit flush course" });
	const { createRequire } = await import("node:module");
	const { flushDataSync } = createRequire(import.meta.url)(path.join(source, "electron/data-sync.cjs"));
	await flushDataSync(`http://localhost:${a.port}`, null);
	assert.ok(JSON.parse(git(remote, "show", "main:graph/courses.json")).courses.some(c => c.name === "Quit flush course"));
	console.log("PASS: Electron quit helper flushed a new course through the real HTTP API.");
} finally {
	await Promise.all([...running].map(stop));
}
