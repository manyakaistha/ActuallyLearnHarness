"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { MANAGED_ITEMS, STORE_MARKER } = require("./data-location.cjs");

const LEGACY_APP_NAME = "LearnHarness";
const MIGRATION_MARKER = ".migrated-from-learnharness";
const PRIVATE_USERDATA_FILES = [
	"auth.json",
	"chatgpt-credentials.json",
	"github-copilot-credentials.json",
	"xai-credentials.json",
	"startup-message-dismissals.json",
];
const LOCAL_DATA_DIRS = ["antigravity", "dictation"];

function lstatSafe(disk, target) {
	try {
		return disk.lstatSync(target, { throwIfNoEntry: false }) ?? null;
	} catch {
		return null;
	}
}

function isOrdinaryFile(disk, target) {
	const stat = lstatSafe(disk, target);
	return Boolean(stat && stat.isFile() && !stat.isSymbolicLink());
}

function isOrdinaryDir(disk, target) {
	const stat = lstatSafe(disk, target);
	return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
}

function copyFileAtomic(disk, src, dst, mode) {
	disk.mkdirSync(path.dirname(dst), { recursive: true });
	const tmp = `${dst}.seed-${randomUUID()}.tmp`;
	try {
		const data = disk.readFileSync(src);
		disk.writeFileSync(tmp, data, { mode, flag: "wx" });
		disk.renameSync(tmp, dst);
	} finally {
		try {
			if (lstatSafe(disk, tmp)) disk.unlinkSync(tmp);
		} catch {
			/* best effort cleanup */
		}
	}
}

function copyDirAtomic(disk, src, dst) {
	disk.mkdirSync(path.dirname(dst), { recursive: true });
	const tmp = `${dst}.seed-${randomUUID()}.tmp`;
	try {
		disk.cpSync(src, tmp, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
		disk.renameSync(tmp, dst);
	} finally {
		try {
			if (lstatSafe(disk, tmp)) disk.rmSync(tmp, { recursive: true, force: true });
		} catch {
			/* best effort cleanup */
		}
	}
}

function writeMarkerAtomic(disk, marker) {
	const tmp = `${marker}.seed-${randomUUID()}.tmp`;
	try {
		disk.writeFileSync(tmp, `${new Date().toISOString()}\n`, { mode: 0o600, flag: "wx" });
		disk.renameSync(tmp, marker);
	} finally {
		try {
			if (lstatSafe(disk, tmp)) disk.unlinkSync(tmp);
		} catch {
			/* best effort cleanup */
		}
	}
}

/**
 * One-time seed of configuration, credentials, and machine-local runtime caches
 * from the sibling legacy `LearnHarness` userData profile into a renamed build's
 * own userData directory (e.g. `LearnHarness Red`). Keeps single-instance locks
 * and Chromium caches isolated while preserving the user's data folder pointer
 * and provider logins seamlessly.
 */
function seedLegacyProfile({ userData, productName, fsImpl = fs, log } = {}) {
	if (!userData || !productName || productName === LEGACY_APP_NAME) {
		return { seeded: false, copied: [], reason: "same-product" };
	}
	if (path.basename(userData) !== productName) {
		return { seeded: false, copied: [], reason: "unexpected-userdata" };
	}
	const marker = path.join(userData, MIGRATION_MARKER);
	if (lstatSafe(fsImpl, marker)) {
		return { seeded: false, copied: [], reason: "already-migrated" };
	}
	const legacyUserData = path.join(path.dirname(userData), LEGACY_APP_NAME);
	if (!isOrdinaryDir(fsImpl, legacyUserData)) {
		return { seeded: false, copied: [], reason: "no-legacy-profile" };
	}

	fsImpl.mkdirSync(userData, { recursive: true });
	const copied = [];

	const legacyPointer = path.join(legacyUserData, "data-location.json");
	const targetPointer = path.join(userData, "data-location.json");
	const targetSettings = path.join(userData, "data", "settings.json");
	if (!lstatSafe(fsImpl, targetPointer) && !lstatSafe(fsImpl, targetSettings) && isOrdinaryFile(fsImpl, legacyPointer)) {
		copyFileAtomic(fsImpl, legacyPointer, targetPointer, 0o600);
		copied.push("data-location.json");
	}

	for (const name of PRIVATE_USERDATA_FILES) {
		const src = path.join(legacyUserData, name);
		const dst = path.join(userData, name);
		if (!lstatSafe(fsImpl, dst) && isOrdinaryFile(fsImpl, src)) {
			copyFileAtomic(fsImpl, src, dst, 0o600);
			copied.push(name);
		}
	}

	const legacyDefaultData = path.join(legacyUserData, "data");
	const targetDefaultData = path.join(userData, "data");
	if (isOrdinaryDir(fsImpl, legacyDefaultData)) {
		for (const dirName of LOCAL_DATA_DIRS) {
			const src = path.join(legacyDefaultData, dirName);
			const dst = path.join(targetDefaultData, dirName);
			if (!lstatSafe(fsImpl, dst) && isOrdinaryDir(fsImpl, src)) {
				copyDirAtomic(fsImpl, src, dst);
				copied.push(`data/${dirName}`);
			}
		}
		const srcCatalog = path.join(legacyDefaultData, "model-catalog.json");
		const dstCatalog = path.join(targetDefaultData, "model-catalog.json");
		if (!lstatSafe(fsImpl, dstCatalog) && isOrdinaryFile(fsImpl, srcCatalog)) {
			copyFileAtomic(fsImpl, srcCatalog, dstCatalog, 0o644);
			copied.push("data/model-catalog.json");
		}

		// When the legacy app used its default data folder (no pointer file),
		// carry across the learning store items once so sessions and settings persist.
		if (!lstatSafe(fsImpl, legacyPointer) && !lstatSafe(fsImpl, targetPointer)) {
			for (const name of [...MANAGED_ITEMS, STORE_MARKER]) {
				const src = path.join(legacyDefaultData, name);
				const dst = path.join(targetDefaultData, name);
				if (lstatSafe(fsImpl, dst)) continue;
				if (isOrdinaryDir(fsImpl, src)) {
					copyDirAtomic(fsImpl, src, dst);
					copied.push(`data/${name}`);
				} else if (isOrdinaryFile(fsImpl, src)) {
					copyFileAtomic(fsImpl, src, dst, 0o600);
					copied.push(`data/${name}`);
				}
			}
		}
	}

	writeMarkerAtomic(fsImpl, marker);
	if (copied.length > 0) {
		log?.(`seeded profile from ${legacyUserData}: ${copied.join(", ")}`);
	}
	return { seeded: true, copied, reason: "migrated" };
}

module.exports = { LEGACY_APP_NAME, MIGRATION_MARKER, seedLegacyProfile };
