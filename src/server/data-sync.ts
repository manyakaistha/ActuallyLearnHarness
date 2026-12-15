import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { DataSyncSettings, DataSyncStatus } from "../core/contracts/data-sync.ts";
import { parseCourseState } from "../core/courses.ts";

export interface ConflictInput { path: string; base: string; ours: string; theirs: string }
export type ConflictResolver = (input: ConflictInput, signal?: AbortSignal) => Promise<string>;
interface Options {
	directory: string;
	configFile: string;
	assertIdle?: () => void;
	acquire?: () => () => void;
	resolveConflict: ConflictResolver;
	onChanged?: () => void | Promise<void>;
}
interface Saved extends DataSyncSettings {
	lastPull: string | null;
	lastPush: string | null;
	lastError: string | null;
	notices: DataSyncStatus["notices"];
}
const defaults: Saved = { enabled: false, remote: "", pullOnStartup: true, pushAutomatically: true, lastPull: null, lastPush: null, lastError: null, notices: [] };
const globals = globalThis as typeof globalThis & { __lhSyncLocks?: Set<string> };
const locks = globals.__lhSyncLocks ??= new Set<string>();
const ignored = ["*.tmp-*", "debug/", "jobs/", "graph/positions.json", "plugins/*/dist/", "node_modules/", "antigravity/", "dictation/", "model-catalog.json", ".DS_Store", ".learnharness-store-id", ".learnharness-copy-*", "auth.json*", "*-credentials.json*", ".env*", "*.pem", "*.key", "id_rsa*", "id_ed25519*"];
const markers = /^(?:<<<<<<< |=======\s*$|>>>>>>> )/m;
const secret = (name: string) => /^auth\.json(?:\.|$)/i.test(name) || /-credentials\.json(?:\.|$)/i.test(name) || name.startsWith(".env") || /\.(?:pem|key)$/i.test(name) || /^id_(?:rsa|ed25519)/.test(name);

function object(text: string): Record<string, any> {
	const value: unknown = JSON.parse(text);
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
	return value;
}
function chatFile(file: string): boolean { return /^chats\/[^/]+\.json$/.test(file) && !file.includes(".conflict-"); }
function chat(text: string) {
	const value = object(text);
	if (typeof value.id !== "string" || typeof value.title !== "string" || typeof value.createdAt !== "string" || typeof value.updatedAt !== "string" || !Array.isArray(value.messages) || value.messages.some((m: any) => !m || typeof m.id !== "string" || typeof m.role !== "string")) throw new Error("Invalid ChatRecord");
	const ids = new Set<string>();
	for (const message of value.messages) {
		if (ids.has(message.id) || !["user", "assistant", "toolResult", "custom"].includes(message.role) || typeof message.timestamp !== "number" || (!Array.isArray(message.content) && typeof message.content !== "string")) throw new Error("Invalid ChatRecord message");
		ids.add(message.id);
	}
	return value;
}

/** The fast path preserves full message bytes, including tool results. */
export function prefixChatMerge(input: ConflictInput): string | null {
	if (!chatFile(input.path)) return null;
	try {
		const ours = chat(input.ours), theirs = chat(input.theirs);
		const [short, long] = ours.messages.length <= theirs.messages.length ? [ours.messages, theirs.messages] : [theirs.messages, ours.messages];
		if (!short.every((m: unknown, i: number) => JSON.stringify(m) === JSON.stringify(long[i]))) return null;
		const newer = ours.updatedAt >= theirs.updatedAt ? ours : theirs;
		return JSON.stringify({ ...newer, messages: long }, null, "\t") + "\n";
	} catch { return null; }
}

export function validateConflict(input: ConflictInput, result: string): void {
	if (markers.test(result)) throw new Error("Merge result contains conflict markers");
	JSON.parse(result);
	if (chatFile(input.path)) {
		const merged = chat(result), ours = chat(input.ours), theirs = chat(input.theirs);
		if (merged.id !== ours.id || merged.id !== theirs.id) throw new Error("Merge changed chat identity");
		const ids = new Set(merged.messages.map((m: any) => m.id));
		if ([...ours.messages, ...theirs.messages].some(m => !ids.has(m.id))) throw new Error("Merge dropped a message id");
	}
	if (input.path === "graph/courses.json") {
		const merged = parseCourseState(JSON.parse(result));
		for (const text of [input.ours, input.theirs]) {
			const original = parseCourseState(JSON.parse(text));
			if (original.courses.some(c => !merged.courses.some(m => m.id === c.id)) || Object.keys(original.membership).some(id => !Object.hasOwn(merged.membership, id))) throw new Error("Merge dropped a course or membership");
		}
	}
}

export function createDataSync(options: Options) {
	const directory = path.resolve(options.directory);
	const configFile = path.resolve(options.configFile);
	if (configFile === directory || configFile.startsWith(directory + path.sep)) throw new Error("Sync config must live outside the data directory");
	function read(): Saved {
		try { return { ...defaults, ...JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ configFile, "utf8"))[directory] }; }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults, notices: [] }; throw error; }
	}
	function save(patch: Partial<Saved>) {
		let all: Record<string, Saved> = {};
		try { all = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ configFile, "utf8")); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		all[directory] = { ...read(), ...patch };
		fs.mkdirSync(path.dirname(configFile), { recursive: true });
		const tmp = `${configFile}.tmp-${randomUUID()}`;
		fs.writeFileSync(tmp, JSON.stringify(all, null, "\t") + "\n", { mode: 0o600 });
		fs.renameSync(tmp, configFile);
	}
	async function gitBytes(args: string[], signal?: AbortSignal): Promise<Buffer> {
		// Never let git discover an enclosing application/source repository.
		if (!["init", "ls-remote"].includes(args[0]!) && !fs.lstatSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ directory, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new Error("The data folder must have its own standalone git repository");
		return new Promise((resolve, reject) => {
			execFile("git", ["-c", "core.quotePath=false", "-c", "commit.gpgsign=false", ...args], {
				cwd: directory, signal, timeout: 20_000, maxBuffer: 64 * 1024 * 1024, encoding: "buffer",
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_MERGE_AUTOEDIT: "no" },
			}, (error, stdout, stderr) => error ? reject(new Error(`git ${args[0]}: ${stderr.toString("utf8").trim() || error.message}`)) : resolve(stdout));
		});
	}
	async function git(args: string[], signal?: AbortSignal): Promise<string> {
		return (await gitBytes(args, signal)).toString("utf8");
	}
	async function maybe(args: string[], signal?: AbortSignal): Promise<string | null> {
		try { return await git(args, signal); } catch (error) { if (signal?.aborted) throw error; return null; }
	}
	async function guard(signal?: AbortSignal) {
		// Keep nested-repository protection, while avoiding machine-local and other
		// ignored trees. A nested .git inside an ignored directory cannot be staged.
		async function ignoredPath(relative: string): Promise<boolean> {
			return new Promise((resolve, reject) => {
				execFile("git", ["-c", "core.quotePath=false", "check-ignore", "--no-index", "-q", "--", relative], { cwd: directory, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, error => {
					if (!error) resolve(true);
					else {
						const code: unknown = (error as { code?: unknown }).code;
						if (code === 1 || code === "1") resolve(false);
						else reject(error);
					}
				});
			});
		}
		async function findNestedGit(dir: string) {
			for (const entry of fs.readdirSync(/* turbopackIgnore: true */ dir, { withFileTypes: true })) {
				if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
				const full = path.join(dir, entry.name);
				if (entry.name === ".git") {
					if (dir !== directory) throw new Error("Sync refuses nested git repositories");
					continue;
				}
				const relative = path.relative(directory, full).split(path.sep).join("/");
				if (!(await ignoredPath(`${relative}/`))) await findNestedGit(full);
			}
		}
		await findNestedGit(directory);
		const files = (await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], signal)).split("\0").filter(Boolean);
		for (const file of files) {
			if (file.split("/").some(secret)) throw new Error(`Secret guard: remove ${file} from the data folder before syncing.`);
			const full = path.join(directory, file);
			if (fs.lstatSync(/* turbopackIgnore: true */ full).isSymbolicLink()) throw new Error(`Sync refuses symbolic links: ${file}`);
		}
	}
	async function checkTree(ref: string, signal: AbortSignal) {
		const tree = (await git(["ls-tree", "-rz", ref], signal)).split("\0").filter(Boolean);
		for (const entry of tree) {
			const file = entry.slice(entry.indexOf("\t") + 1);
			if (file.split("/").some(secret) || file === ".learnharness-store-id" || entry.startsWith("120000 ") || entry.startsWith("160000 ")) throw new Error(`Unsafe remote entry: ${file}. Remove it from the remote before syncing.`);
		}
	}
	async function commit(signal: AbortSignal) {
		if (await maybe(["rev-parse", "-q", "--verify", "MERGE_HEAD"], signal)) {
			try { await git(["merge", "--abort"], signal); }
			catch {
				try { await git(["reset", "--merge"], signal); }
				catch { throw new Error("Cannot recover the interrupted Git merge; refusing to commit sync data."); }
			}
		}
		await guard(signal);
		const root = (await git(["rev-parse", "--show-toplevel"], signal)).trim();
		if (fs.realpathSync(root) !== fs.realpathSync(directory)) throw new Error("Data directory must be its own git repository");
		if (read().remote && (await git(["remote", "get-url", "origin"], signal)).trim() !== read().remote) throw new Error("Git origin changed. Reconnect the remote in Settings before syncing.");
		await git(["add", "-A", "--", "."], signal);
		const staged = (await git(["diff", "--cached", "--name-only", "-z"], signal)).split("\0").filter(Boolean);
		const stagedFiles = (await git(["diff", "--cached", "--name-only", "--diff-filter=ACMRTUXB", "-z"], signal)).split("\0").filter(Boolean);
		for (const file of stagedFiles) {
			if (file.includes(".conflict-")) continue;
			const bytes = await gitBytes(["show", `:${file}`], signal);
			if (!bytes.includes(0) && markers.test(bytes.toString("utf8"))) throw new Error(`Staged data contains conflict markers: ${file}`);
		}
		if (staged.length) await git(["commit", "-m", `sync: ${os.hostname()} ${new Date().toISOString()}`], signal);
	}
	async function agentMerge(input: ConflictInput, signal: AbortSignal): Promise<string> {
		if (signal.aborted) throw signal.reason;
		return new Promise((resolve, reject) => {
			const aborted = () => reject(signal.reason);
			signal.addEventListener("abort", aborted, { once: true });
			Promise.resolve().then(() => options.resolveConflict(input, signal)).then(resolve, reject)
				.finally(() => signal.removeEventListener("abort", aborted));
		});
	}
	async function resolveFiles(signal: AbortSignal) {
		const files = (await git(["diff", "--name-only", "--diff-filter=U", "-z"], signal)).split("\0").filter(Boolean);
		for (const file of files) {
			if (path.isAbsolute(file) || file.split("/").includes("..")) throw new Error("Invalid conflict path");
			const stages = (await git(["ls-files", "-u", "-z", "--", file], signal)).split("\0").filter(Boolean).map(entry => Number(/^\d+ [a-f0-9]+ (\d)\t/.exec(entry)?.[1]));
			const stage = (number: number) => stages.includes(number) ? gitBytes(["show", `:${number}:${file}`], signal) : Promise.resolve(null);
			const base = await stage(1);
			const ours = await stage(2);
			const theirs = await stage(3);
			const input = { path: file, base: base?.toString("utf8") ?? "", ours: ours?.toString("utf8") ?? "", theirs: theirs?.toString("utf8") ?? "" };
			let result: string | Buffer | null = null;
			try {
				if (ours?.includes(0) || theirs?.includes(0)) throw new Error("Binary conflict requires manual review");
				result = prefixChatMerge(input) ?? await agentMerge(input, signal);
				validateConflict(input, result);
			} catch (error) {
				if (signal.aborted) throw error;
				result = ours;
				const at = new Date().toISOString();
				const copy = file.replace(/\.[^/.]+$/, "") + `.conflict-${at.replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.json`;
				fs.mkdirSync(path.dirname(path.join(directory, copy)), { recursive: true });
				// The copy is a recovery artifact; preserve the remote bytes verbatim.
				fs.writeFileSync(path.join(directory, copy), theirs ?? "null\n");
				await git(["add", "--", copy], signal);
				save({ notices: [...read().notices, { path: file, copy, at, message: `Kept this device's version: ${(error as Error).message}` }].slice(-100) });
			}
			if (result !== null) {
				if (markers.test(result.toString())) throw new Error(`Conflict markers in preserved version of ${file}`);
				fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
				fs.writeFileSync(path.join(directory, file), result);
				await git(["add", "--", file], signal);
			} else await git(["rm", "--", file], signal);
		}
	}
	async function merge(signal: AbortSignal) {
		await git(["fetch", "origin"], signal);
		const branch = read().remote && (await maybe(["symbolic-ref", "--short", "HEAD"], signal))?.trim();
		const remoteBranches = (await git(["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"], signal)).trim().split("\n").filter(b => b && b !== "origin/HEAD");
		if (!remoteBranches.length) { save({ lastPull: new Date().toISOString() }); return; }
		const remoteHead = (await maybe(["symbolic-ref", "refs/remotes/origin/HEAD"], signal))?.trim();
		const upstream = (await maybe(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], signal))?.trim();
		const target = upstream && remoteBranches.includes(upstream) ? upstream : remoteBranches.includes(`origin/${branch}`) ? `origin/${branch}` : remoteHead || remoteBranches[0]!;
		await checkTree(target, signal);
		const before = (await maybe(["rev-parse", "HEAD"], signal))?.trim();
		try { await git(["merge", "--ff", "--no-edit", "--allow-unrelated-histories", target], signal); }
		catch (error) {
			if (!(await git(["diff", "--name-only", "--diff-filter=U"], signal)).trim()) throw error;
			await resolveFiles(signal);
			if (fs.existsSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ directory, ".git"))) await guard(signal);
			await git(["commit", "--no-edit"], signal);
		}
		const after = (await git(["rev-parse", "HEAD"], signal)).trim();
		if (branch) await git(["branch", "--set-upstream-to", target.replace("refs/remotes/", "")], signal);
		if (before !== after) await options.onChanged?.();
		save({ lastPull: new Date().toISOString() });
	}
	async function run(operation: (signal: AbortSignal) => Promise<void>, timeoutMs = 60_000) {
		if (locks.has(directory)) throw new Error("A data sync is already running");
		let release: (() => void) | undefined;
		const noticesBefore = read().notices;
		locks.add(directory);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("Data sync timed out")), timeoutMs);
		const signal = controller.signal;
		try {
			options.assertIdle?.();
			release = options.acquire?.();
			if (fs.existsSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ directory, ".git"))) await guard(signal);
			await operation(signal);
			save({ lastError: null });
		} catch (error) {
			// Abort with a fresh timeout, even if the operation's signal expired.
			if (await maybe(["rev-parse", "-q", "--verify", "MERGE_HEAD"])) await git(["merge", "--abort"]);
			save({ lastError: (error as Error).message, notices: noticesBefore });
			throw error;
		} finally { clearTimeout(timer); locks.delete(directory); release?.(); }
	}
	async function status(): Promise<DataSyncStatus> {
		const saved = read();
		if (!fs.existsSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ directory, ".git"))) return { ...saved, branch: null, ahead: 0, behind: 0, dirtyCount: 0, running: locks.has(directory) };
		const branch = (await maybe(["symbolic-ref", "--short", "HEAD"]))?.trim() || null;
		const counts = (await maybe(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]))?.trim().split(/\s+/).map(Number) ?? [0, 0];
		const dirty = (await maybe(["status", "--porcelain", "-z"]))?.split("\0").filter(Boolean) ?? [];
		let dirtyCount = 0;
		for (let i = 0; i < dirty.length; i++) { dirtyCount++; if (/^[RC]|^.[RC]/.test(dirty[i]!)) i++; }
		return { ...saved, branch, ahead: counts[0] ?? 0, behind: counts[1] ?? 0, dirtyCount, running: locks.has(directory) };
	}
	async function pushHead(signal: AbortSignal) {
		const upstream = (await maybe(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], signal))?.trim();
		await git(["push", "-u", "origin", upstream?.startsWith("origin/") ? `HEAD:refs/heads/${upstream.slice(7)}` : "HEAD"], signal);
	}
	async function pushInner(signal: AbortSignal) {
		await commit(signal);
		try { await pushHead(signal); }
		catch {
			await merge(signal);
			await pushHead(signal);
		}
		save({ lastPush: new Date().toISOString() });
	}
	return {
		status,
		settings: read,
		configure(patch: Partial<DataSyncSettings>) { save(patch); },
		async init(remote: string) {
			if (!remote || /[\r\n\0]/.test(remote) || !(/^(?:https:\/\/|ssh:\/\/|file:\/\/|git@[\w.-]+:|\/)/.test(remote))) throw new Error("Use an HTTPS, SSH, or file remote URL");
			if ((/^https:\/\//.test(remote) && new URL(remote).username) || (/^(?:https|ssh):\/\//.test(remote) && new URL(remote).password)) throw new Error("Keep credentials out of the remote URL; use your existing git credential helper");
			options.assertIdle?.();
			fs.mkdirSync(directory, { recursive: true });
			await run(async signal => {
				if (!fs.existsSync(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ directory, ".git"))) {
					const refs = await git(["ls-remote", "--symref", remote, "HEAD"], signal);
					const remoteBranch = /^ref: refs\/heads\/(.+)	HEAD$/m.exec(refs)?.[1] ?? "main";
					await git(["init", "-b", remoteBranch], signal);
				}
				const existingRoot = (await git(["rev-parse", "--show-toplevel"], signal)).trim();
				if (fs.realpathSync(existingRoot) !== fs.realpathSync(directory)) throw new Error("Data directory must be its own git repository");
				for (const [name, lines] of [[".gitignore", ignored], [".gitattributes", ["*.jsonl merge=union"]]] as const) {
					const file = path.join(/* turbopackIgnore: true */ directory, name);
					const existing = fs.existsSync(/* turbopackIgnore: true */ file) ? fs.readFileSync(/* turbopackIgnore: true */ file, "utf8") : "";
					const missing = lines.filter(l => !existing.split("\n").includes(l));
					if (missing.length) fs.writeFileSync(/* turbopackIgnore: true */ file, existing + (existing && !existing.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
				}
				const origin = await maybe(["remote", "get-url", "origin"], signal);
				await git(origin === null ? ["remote", "add", "origin", remote] : ["remote", "set-url", "origin", remote], signal);
				const previous = read();
				try {
					save({ remote, enabled: false });
					await git(["rm", "-r", "--cached", "--ignore-unmatch", "-q", "--", "dictation"], signal);
					await commit(signal);
					await merge(signal);
					await pushInner(signal);
					save({ enabled: true });
				} catch (error) {
					// A reconnect is provisional until its initial fetch/merge/push works.
					// Preserve the prior working settings and matching Git origin on failure.
					if (origin === null) await maybe(["remote", "remove", "origin"]);
					else await git(["remote", "set-url", "origin", origin]);
					save({ remote: previous.remote, enabled: previous.enabled });
					throw error;
				}
			});
			return status();
		},
		async pull(timeoutMs?: number) {
			if (!read().enabled) return status();
			await run(async signal => { await commit(signal); await merge(signal); }, timeoutMs);
			return status();
		},
		async push(timeoutMs?: number) {
			if (!read().enabled) return status();
			await run(pushInner, timeoutMs);
			return status();
		},
		async sync() {
			if (!read().enabled) throw new Error("Enable sync first");
			await run(async signal => { await commit(signal); await merge(signal); await pushInner(signal); });
			return status();
		},
	};
}
