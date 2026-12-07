import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createDataSync, type ConflictResolver } from "../src/server/data-sync.ts";
import { beginDataActivity, beginDataMigration } from "../src/store/data-write-gate.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const message = (id: string, timestamp = 1) => ({ id, role: "user", content: id, timestamp });
const record = (ids: string[], updatedAt = "2026-01-01") => ({ id: "chat_test", title: "Session", createdAt: "2026-01-01", updatedAt, version: 2, messages: ids.map((id, i) => message(id, i)) });
function put(dir: string, file: string, value: unknown) {
	fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
	fs.writeFileSync(path.join(dir, file), typeof value === "string" ? value : JSON.stringify(value, null, "\t") + "\n");
}
function read(dir: string, file: string) { return JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")); }
async function fixture(t: TestContext, resolver: ConflictResolver = async () => { throw new Error("No merge model"); }) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sync-test-"));
	t.after(() => fs.rmSync(root, { recursive: true }));
	const remote = path.join(root, "remote.git");
	fs.mkdirSync(remote);
	git(remote, "init", "--bare", "-b", "main");
	const a = path.join(root, "a"), b = path.join(root, "b");
	for (const dir of [a, b]) {
		fs.mkdirSync(dir);
		git(dir, "init", "-b", "main");
		git(dir, "config", "user.name", "Sync Test");
		git(dir, "config", "user.email", "sync@example.invalid");
	}
	let changed = 0;
	const make = (dir: string, resolveConflict = resolver, extra = {}) => createDataSync({ directory: dir, configFile: path.join(root, `${path.basename(dir)}-local.json`), resolveConflict, onChanged: () => { changed++; }, ...extra });
	const A = make(a), B = make(b);
	return { root, remote, url: pathToFileURL(remote).href, a, b, A, B, make, changed: () => changed };
}
async function paired(t: TestContext, resolver?: ConflictResolver) {
	const f = await fixture(t, resolver);
	put(f.a, "chats/chat_test.json", record(["m1"]));
	await f.A.init(f.url);
	await f.B.init(f.url);
	return f;
}
function clean(dir: string) {
	assert.equal(fs.existsSync(path.join(dir, ".git/MERGE_HEAD")), false, "no pending merge");
	assert.equal(git(dir, "diff", "--name-only", "--diff-filter=U"), "");
	for (const file of git(dir, "ls-files", "-z").split("\0").filter(Boolean)) {
		assert.doesNotMatch(fs.readFileSync(path.join(dir, file), "utf8"), /^(<<<<<<< |=======\s*$|>>>>>>> )/m, file);
	}
}

test("initial sync, separate local configs, pull and push between two data stores", async t => {
	const f = await paired(t);
	const excluded = ["write.tmp-123", "debug/events.jsonl", "jobs/job.json", "graph/positions.json", "plugins/example/dist/code.js", "node_modules/cache.json", "antigravity/cookies", "model-catalog.json", ".DS_Store", ".learnharness-store-id"];
	for (const file of excluded) put(f.a, file, "local only");
	await f.A.push();
	const tracked = git(f.a, "ls-files", "-z").split("\0");
	for (const file of excluded) assert.ok(!tracked.includes(file), `${file} must not be committed`);
	assert.deepEqual(read(f.b, "chats/chat_test.json"), record(["m1"]));
	put(f.a, "chats/chat_a.json", { ...record([]), id: "chat_a" });
	put(f.b, "chats/chat_b.json", { ...record([]), id: "chat_b" });
	assert.equal((await f.A.status()).dirtyCount, 1);
	await f.A.push();
	await f.B.push(); // Rejected push fetches, merges and retries once.
	await f.A.pull();
	assert.ok(fs.existsSync(path.join(f.a, "chats/chat_b.json")));
	assert.ok(fs.existsSync(path.join(f.b, "chats/chat_a.json")));
	const status = await f.B.status();
	assert.equal(status.enabled, true);
	assert.equal(status.branch, "main");
	assert.equal(status.ahead, 0);
	assert.equal(status.behind, 0);
	assert.equal(status.dirtyCount, 0);
	assert.ok(status.lastPush && status.lastPull);
	assert.equal(status.lastError, null);
	assert.ok(f.changed());
	assert.doesNotMatch(git(f.a, "ls-files"), /local\.json/);
	clean(f.a); clean(f.b);
});

test("init ignores and untracks already tracked dictation model files", async t => {
	const f = await fixture(t);
	put(f.a, "dictation/models/model.bin", "large model payload");
	git(f.a, "add", "-f", "dictation/models/model.bin");
	git(f.a, "config", "user.name", "Sync Test"); git(f.a, "config", "user.email", "sync@example.invalid");
	git(f.a, "commit", "-m", "existing model");
	await f.A.init(f.url);
	assert.equal(git(f.a, "ls-files", "dictation/models/model.bin"), "");
	assert.equal(git(f.remote, "ls-tree", "-r", "--name-only", "main").includes("dictation/models/model.bin"), false);
	clean(f.a);
});

test("an interrupted merge is aborted before sync commits or pushes", async t => {
	const f = await paired(t);
	put(f.a, "chats/chat_test.json", record(["m1", "from-a"])); await f.A.push();
	put(f.b, "chats/chat_test.json", record(["m1", "from-b"]));
	git(f.b, "add", "chats/chat_test.json"); git(f.b, "commit", "-m", "local divergent edit");
	git(f.b, "fetch", "origin");
	assert.throws(() => git(f.b, "merge", "origin/main"));
	assert.ok(fs.existsSync(path.join(f.b, ".git/MERGE_HEAD")));
	assert.match(fs.readFileSync(path.join(f.b, "chats/chat_test.json"), "utf8"), /^<<<<<<< /m);
	await f.B.push();
	assert.equal(fs.existsSync(path.join(f.b, ".git/MERGE_HEAD")), false);
	assert.doesNotMatch(git(f.remote, "show", "main:chats/chat_test.json"), /^<<<<<<< |^=======\s*$|^>>>>>>> /m);
	assert.doesNotMatch(git(f.remote, "log", "--format=%B", "main"), /<<<<<<< |^=======\s*$|^>>>>>>> /m);
	clean(f.b);
});

test("prefix chat merge takes longer history and newer scalar fields without a model call", async t => {
	let calls = 0;
	const f = await paired(t, async () => { calls++; throw new Error("must not call"); });
	put(f.a, "chats/chat_test.json", record(["m1", "m2"], "2026-02-01"));
	put(f.b, "chats/chat_test.json", { ...record(["m1", "m2", "m3"], "2026-01-02"), title: "Older scalar" });
	await f.A.push(); await f.B.push();
	assert.deepEqual(read(f.b, "chats/chat_test.json").messages.map((m: { id: string }) => m.id), ["m1", "m2", "m3"]);
	assert.equal(read(f.b, "chats/chat_test.json").updatedAt, "2026-02-01");
	assert.equal(calls, 0);
	clean(f.b);
});

test("true divergence invokes one merge call with base/ours/theirs and validates message union", async t => {
	let calls = 0;
	const f = await paired(t, async input => {
		calls++;
		assert.equal(input.path, "chats/chat_test.json");
		assert.deepEqual(JSON.parse(input.base).messages.map((m: { id: string }) => m.id), ["m1"]);
		assert.equal(JSON.parse(input.ours).messages.at(-1).id, "b");
		assert.equal(JSON.parse(input.theirs).messages.at(-1).id, "a");
		return JSON.stringify(record(["m1", "a", "b"]));
	});
	put(f.a, "chats/chat_test.json", record(["m1", "a"]));
	put(f.b, "chats/chat_test.json", record(["m1", "b"]));
	await f.A.push(); await f.B.push();
	assert.equal(calls, 1);
	assert.equal(read(f.b, "chats/chat_test.json").messages.length, 3);
	clean(f.b);
});

for (const [label, output] of [["invalid JSON", "bad"], ["missing message", JSON.stringify(record(["m1"]))], ["conflict markers", '<<<<<<< ours\n{}\n=======\n{}\n>>>>>>> theirs']] as const) {
	test(`invalid model output (${label}) preserves ours and writes a recovery copy`, async t => {
		const f = await paired(t, async () => output);
		const ours = record(["m1", "b"]), theirs = record(["m1", "a"]);
		put(f.a, "chats/chat_test.json", theirs); put(f.b, "chats/chat_test.json", ours);
		await f.A.push(); await f.B.push();
		assert.deepEqual(read(f.b, "chats/chat_test.json"), ours);
		const status = await f.B.status();
		assert.equal(status.notices.length, 1);
		assert.deepEqual(read(f.b, status.notices[0]!.copy), theirs);
		assert.match(status.notices[0]!.copy, /chat_test\.conflict-.*\.json$/);
		assert.doesNotMatch(path.basename(status.notices[0]!.copy), /^[A-Za-z0-9_-]+\.json$/);
		clean(f.b);
	});
}

test("JSONL ledgers union-merge using committed gitattributes", async t => {
	const f = await paired(t);
	put(f.a, "graph/nodes.jsonl", '{"id":"base"}\n'); await f.A.push(); await f.B.pull();
	put(f.a, "graph/nodes.jsonl", '{"id":"base"}\n{"id":"a"}\n');
	put(f.b, "graph/nodes.jsonl", '{"id":"base"}\n{"id":"b"}\n');
	await f.A.push(); await f.B.push();
	const lines = fs.readFileSync(path.join(f.b, "graph/nodes.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l).id);
	assert.deepEqual(new Set(lines), new Set(["base", "a", "b"]));
	clean(f.b);
});

test("secret guard ignores gitignored files and dirs but refuses a stageable secret", async t => {
	const f = await paired(t);
	put(f.a, "x.key", "a Keynote file");
	fs.mkdirSync(path.join(f.a, "antigravity"), { recursive: true });
	fs.symlinkSync("/tmp/nonexistent-runtime-target", path.join(f.a, "antigravity", "runtime-link"));
	await f.A.push();
	assert.ok(!git(f.a, "ls-files").split("\n").includes("x.key"));
	fs.writeFileSync(path.join(f.a, ".gitignore"), fs.readFileSync(path.join(f.a, ".gitignore"), "utf8") + "!x.pem\n");
	put(f.a, "x.pem", "private key");
	const head = git(f.remote, "rev-parse", "refs/heads/main");
	await assert.rejects(f.A.push(), /Secret guard/);
	assert.match((await f.A.status()).lastError!, /Secret guard/);
	assert.equal(git(f.remote, "rev-parse", "refs/heads/main"), head);
	clean(f.a);
});

test("failed reconnect restores the previous working remote and reports the error", async t => {
	const f = await paired(t);
	const original = (await f.A.settings()).remote;
	const missingRemote = pathToFileURL(path.join(f.root, "missing.git")).href;
	await assert.rejects(f.A.init(missingRemote), /fetch|remote|fatal/i);
	const status = await f.A.status();
	assert.equal(status.enabled, true);
	assert.equal(status.remote, original);
	assert.match(status.lastError ?? "", /fetch|remote|fatal/i);
	assert.equal(git(f.a, "remote", "get-url", "origin"), original);
});

test("busy data activity refuses pull and push, then releases", async t => {
	const f = await paired(t);
	const sync = f.make(f.b, undefined, { acquire: beginDataMigration });
	const release = beginDataActivity();
	await assert.rejects(sync.pull(), /running/);
	await assert.rejects(sync.push(), /running/);
	release();
	await sync.pull();
	clean(f.b);
});

test("single flight rejects overlapping operations during a real divergent merge", async t => {
	let entered!: () => void, finish!: () => void;
	const started = new Promise<void>(resolve => { entered = resolve; });
	const proceed = new Promise<void>(resolve => { finish = resolve; });
	const f = await paired(t, async () => { entered(); await proceed; return JSON.stringify(record(["m1", "a", "b"])); });
	put(f.a, "chats/chat_test.json", record(["m1", "a"])); put(f.b, "chats/chat_test.json", record(["m1", "b"]));
	await f.A.push();
	const pushing = f.B.push(); await started;
	await assert.rejects(f.B.pull(), /already running/);
	finish(); await pushing;
	clean(f.b);
});

test("timeout aborts a pending merge and restores ours with no MERGE_HEAD", async t => {
	// Even an unresponsive provider cannot hold the data-write gate forever.
	const f = await paired(t, async () => new Promise<string>(() => {}));
	put(f.a, "chats/chat_test.json", record(["m1", "a"])); put(f.b, "chats/chat_test.json", record(["m1", "b"]));
	await f.A.push();
	await assert.rejects(f.B.pull(500), /timed out|abort/);
	assert.deepEqual(read(f.b, "chats/chat_test.json").messages.map((m: { id: string }) => m.id), ["m1", "b"]);
	clean(f.b);
});

test("remote secret is rejected before merge", async t => {
	const f = await paired(t);
	await f.A.pull();
	put(f.a, "auth.json", "secret");
	git(f.a, "add", "-f", "auth.json"); git(f.a, "commit", "-m", "external unsafe commit"); git(f.a, "push");
	await assert.rejects(f.B.pull(), /Unsafe remote entry/);
	assert.equal(fs.existsSync(path.join(f.b, "auth.json")), false);
	clean(f.b);
});

test("existing remote default branch is used even when local branch has a different name", async t => {
	const f = await fixture(t);
	git(f.a, "symbolic-ref", "HEAD", "refs/heads/master");
	git(f.remote, "symbolic-ref", "HEAD", "refs/heads/master");
	put(f.a, "chats/chat_test.json", record(["m1"]));
	await f.A.init(f.url); await f.B.init(f.url);
	put(f.b, "other.json", { value: "from b" }); await f.B.push(); await f.A.pull();
	assert.equal(read(f.a, "other.json").value, "from b");
	assert.equal(git(f.b, "rev-parse", "--abbrev-ref", "@{upstream}"), "origin/master");
	assert.equal(git(f.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads"), "master");
	clean(f.b);
});

test("course merges reject malformed shapes and preserve courses/membership", async t => {
	const { validateConflict } = await import("../src/server/data-sync.ts");
	const course = (id: string) => ({ id, name: id, createdAt: "2026-01-01", includes: [], folders: [] });
	const state = (id: string) => ({ version: 1, courses: [course(id)], membership: { [id]: id }, folderFiles: {}, sessionFiles: {} });
	const input = { path: "graph/courses.json", base: "", ours: JSON.stringify(state("a")), theirs: JSON.stringify(state("b")) };
	assert.throws(() => validateConflict(input, "{}"), /invalid/);
	assert.throws(() => validateConflict(input, input.ours), /dropped/);
	assert.doesNotThrow(() => validateConflict(input, JSON.stringify({ version: 1, courses: [course("a"), course("b")], membership: { a: "a", b: "b" }, folderFiles: {}, sessionFiles: {} })));
});

test("init creates a repository in a new data directory and discovers remote history", async t => {
	const f = await fixture(t);
	put(f.a, "chats/chat_test.json", record(["m1"])); await f.A.init(f.url);
	fs.rmSync(path.join(f.b, ".git"), { recursive: true });
	const previous = process.env.GIT_CONFIG_GLOBAL;
	const globalConfig = path.join(f.root, "gitconfig");
	fs.writeFileSync(globalConfig, '[user]\n name = Sync Test\n email = sync@example.invalid\n');
	process.env.GIT_CONFIG_GLOBAL = globalConfig;
	try {
		await f.B.init(f.url);
		assert.equal(read(f.b, "chats/chat_test.json").id, "chat_test");
		assert.equal(git(f.b, "symbolic-ref", "--short", "HEAD"), "main");
		clean(f.b);
	} finally {
		if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = previous;
	}
});

test("chat store lists the real chat and skips saved conflict copies", async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-sync-chat-list-"));
	t.after(() => fs.rmSync(root, { recursive: true }));
	process.env.LH_DATA_DIR = root;
	delete process.env.LH_DATA_CONFIG_FILE;
	process.env.LH_AUTH_FILE = path.join(root, "..", `${path.basename(root)}-auth.json`);
	put(root, "chats/chat_test.json", record(["m1"]));
	put(root, "chats/chat_test.conflict-2026-01-01.json", record(["m1", "remote"]));
	const { chatStore } = await import("../src/store/chats.ts");
	assert.deepEqual(chatStore.listChats().map(c => c.id), ["chat_test"]);
});

test("binary conflicts preserve exact bytes on both sides", async t => {
	const f = await paired(t);
	const file = "course-files/test/attachment.bin";
	put(f.a, file, "placeholder");
	fs.writeFileSync(path.join(f.a, file), Buffer.from([0, 1, 255, 2]));
	await f.A.push(); await f.B.pull();
	const ours = Buffer.from([0, 1, 254, 2]), theirs = Buffer.from([0, 1, 253, 2]);
	fs.writeFileSync(path.join(f.a, file), theirs); fs.writeFileSync(path.join(f.b, file), ours);
	await f.A.push(); await f.B.push();
	assert.deepEqual(fs.readFileSync(path.join(f.b, file)), ours);
	const notice = (await f.B.status()).notices[0]!;
	assert.deepEqual(fs.readFileSync(path.join(f.b, notice.copy)), theirs);
	clean(f.b);
});

test("sync never stages or commits an enclosing application repository", async t => {
	const f = await fixture(t);
	const nested = path.join(f.a, "uninitialized-data");
	fs.mkdirSync(nested);
	put(f.a, "app.json", { keep: true });
	git(f.a, "add", "."); git(f.a, "commit", "-m", "application baseline");
	const head = git(f.a, "rev-parse", "HEAD");
	const sync = createDataSync({ directory: nested, configFile: path.join(f.root, "nested-local.json"), resolveConflict: async () => "{}" });
	sync.configure({ enabled: true, remote: f.url });
	await assert.rejects(sync.push(), /own standalone git repository/);
	assert.equal(git(f.a, "rev-parse", "HEAD"), head);
	assert.equal(git(f.a, "status", "--porcelain"), "");
});
