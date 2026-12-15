import fs from "node:fs";
import path from "node:path";
import { AUTH_FILE, PATHS, onDataDirChange, assertDataStoreWritable, mkdirDataDirectory } from "../../config.ts";
import { beginDataMigration } from "../store/data-write-gate.ts";
import { createDataSync } from "./data-sync.ts";
import { resolveDataConflict } from "./data-sync-agent.ts";
import { assertDataDirectoryIdle, broadcastDataDirSwitch } from "./data-directory.ts";
import type { DataSyncSettings } from "../core/contracts/data-sync.ts";

function currentSync() {
	return createDataSync({
		directory: PATHS.data,
		configFile: process.env.LH_SYNC_CONFIG_FILE ?? path.join(path.dirname(AUTH_FILE), "data-sync.json"),
		assertIdle: () => { assertDataStoreWritable(); assertDataDirectoryIdle(); },
		acquire: beginDataMigration,
		resolveConflict: resolveDataConflict,
		onChanged: broadcastDataDirSwitch,
	});
}
export const dataSyncStatus = () => currentSync().status();
export async function dataSyncRequest(raw: unknown) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected a sync request");
	const body = raw as Record<string, unknown>;
	const sync = currentSync();
	if (body.action === "sync") return sync.sync();
	if (body.action === "quit") {
		if (sync.settings().pushAutomatically) await sync.push(7000);
		return sync.status();
	}
	if (body.action === "configure") {
		const patch: Partial<DataSyncSettings> = {};
		for (const key of ["enabled", "pullOnStartup", "pushAutomatically"] as const) {
			if (body[key] !== undefined) {
				if (typeof body[key] !== "boolean") throw new Error(`${key} must be a boolean`);
				patch[key] = body[key];
			}
		}
		if (body.remote !== undefined && typeof body.remote !== "string") throw new Error("remote must be a string");
		if (body.enabled === true) {
			await sync.init(typeof body.remote === "string" ? body.remote.trim() : sync.settings().remote);
		} else if (typeof body.remote === "string" && body.remote.trim() !== sync.settings().remote) {
			throw new Error("Enable sync to connect a new remote");
		}
		sync.configure(patch);
		return sync.status();
	}
	throw new Error("Unknown sync action");
}

/** Recursive watch catches atomic replacements, append-only ledgers, plugin writes
 * and deletions. Timers and watchers are replaced after a data-folder switch. */
export async function initializeDataSync(): Promise<void> {
	if (process.env.NODE_ENV === "test") return;
	const global = globalThis as typeof globalThis & { __lhSyncInitialized?: boolean };
	if (global.__lhSyncInitialized) return;
	global.__lhSyncInitialized = true;
	let watcher: fs.FSWatcher | undefined;
	let timer: NodeJS.Timeout | undefined;
	let generation = 0;
	function schedule() {
		if (timer) clearTimeout(timer);
		const root = PATHS.data;
		timer = setTimeout(async () => {
			if (root !== PATHS.data) return;
			try {
				const sync = currentSync();
				if (sync.settings().enabled && sync.settings().pushAutomatically) await sync.push();
			} catch (error) {
				console.error("[data-sync] automatic push deferred:", error);
				schedule(); // Busy or offline: retry after another idle interval.
			}
		}, 120_000);
		timer.unref();
	}
	function watch() {
		watcher?.close();
		if (timer) clearTimeout(timer);
		try {
			if (!fs.existsSync(/* turbopackIgnore: true */ PATHS.data)) mkdirDataDirectory(PATHS.data);
			watcher = fs.watch(PATHS.data, { recursive: true, persistent: false }, (_event, name) => {
				const file = String(name ?? "").replaceAll("\\", "/");
				if (file.split("/").includes(".git") || /^(?:debug|jobs|node_modules)\//.test(file) || file.includes(".tmp-") || file === "graph/positions.json" || /^plugins\/[^/]+\/dist\//.test(file)) return;
				schedule();
			});
			watcher.on("error", error => console.error("[data-sync] file watcher:", error));
			schedule(); // Also catch writes made before watcher installation.
		} catch (error) { console.error("[data-sync] could not watch data directory:", error); }
	}
	async function start() {
		const ticket = ++generation;
		try {
			const sync = currentSync();
			if (sync.settings().enabled && sync.settings().pullOnStartup) await sync.pull(20_000);
		} catch (error) { console.error("[data-sync] startup pull failed:", error); }
		finally { if (ticket === generation) watch(); }
	}
	onDataDirChange(() => { void start(); });
	await start();
}

export function readDataSyncConflict(copy: string): Buffer {
	const notices = currentSync().settings().notices;
	if (!notices.some(n => n.copy === copy)) throw new Error("Unknown conflict copy");
	const file = path.resolve(PATHS.data, copy);
	if (!file.startsWith(path.resolve(PATHS.data) + path.sep)) throw new Error("Invalid conflict path");
	return fs.readFileSync(/* turbopackIgnore: true */ file);
}
