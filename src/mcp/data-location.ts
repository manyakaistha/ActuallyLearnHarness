import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readPointer, validateTree, verifyStore } from "../../electron/data-location.cjs";

export function desktopPointer(home = os.homedir(), platform = process.platform): string {
	const base = platform === "darwin" ? path.join(home, "Library", "Application Support")
		: platform === "win32" ? process.env.APPDATA ?? path.join(home, "AppData", "Roaming")
			: path.join(home, ".config");
	return path.join(base, "LearnHarness", "data-location.json");
}

/** No initialization, migration, fallback from a broken pointer, or writes. */
export function resolveMcpDataDir(repo: string, explicit?: string): { dataDir: string; storeId: string | null } {
	const override = explicit ?? process.env.LH_DATA_DIR;
	if (override) {
		const resolved = path.resolve(override);
		return { dataDir: fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved, storeId: null };
	}
	const pointer = readPointer(desktopPointer());
	if (pointer) {
		if (pointer.storeId) verifyStore(pointer.dataDir, pointer.storeId);
		else {
			// Legacy pointers have no identity. Still refuse missing or linked stores.
			const stat = fs.lstatSync(pointer.dataDir);
			if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(pointer.dataDir) !== pointer.dataDir) {
				throw new Error("Configured data folder is unavailable or unsafe");
			}
		}
		validateTree(pointer.dataDir);
		return { dataDir: pointer.dataDir, storeId: pointer.storeId };
	}
	return { dataDir: path.join(repo, "data"), storeId: null };
}
