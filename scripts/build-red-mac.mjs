#!/usr/bin/env node
/**
 * Build a local macOS arm64 LearnHarness Red distribution (DMG + ZIP +
 * blockmaps + latest-mac.yml) without requiring a paid Apple Developer ID
 * certificate or notarization. The packaged bundle uses ad-hoc signing and
 * LearnHarness Red's built-in macOS ad-hoc auto-updater pointing at
 * manyakaistha/ActuallyLearnHarness GitHub Releases.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import yaml from "js-yaml";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const builderConfig = yaml.load(fs.readFileSync(path.join(ROOT, "electron-builder.yml"), "utf8"));
const version = pkg.version;
const productName = builderConfig.productName ?? pkg.productName ?? "LearnHarness Red";
const skipBuild = process.argv.includes("--skip-next-build");

function run(cmd, args, extraEnv = {}) {
	console.log(`\n[build-red-mac] $ ${cmd} ${args.join(" ")}`);
	const res = spawnSync(cmd, args, {
		cwd: ROOT,
		stdio: "inherit",
		env: { ...process.env, ...extraEnv },
	});
	if (res.status !== 0) {
		console.error(`[build-red-mac] command failed with exit ${res.status ?? "signal"}: ${cmd}`);
		process.exit(res.status ?? 1);
	}
}

function sha512Base64(filePath) {
	const hash = crypto.createHash("sha512");
	hash.update(fs.readFileSync(filePath));
	return hash.digest("base64");
}

if (!skipBuild) {
	fs.rmSync(DIST, { recursive: true, force: true });
	fs.rmSync(path.join(ROOT, ".next"), { recursive: true, force: true });
	run("npm", ["run", "build"]);
	run(process.execPath, ["scripts/smoke-provider-runtime.mjs"]);
	run(process.execPath, ["scripts/build-server.mjs"]);
	run(process.execPath, ["scripts/smoke-server.mjs", "--electron"]);
} else {
	fs.rmSync(DIST, { recursive: true, force: true });
}

const developerDir = process.env.DEVELOPER_DIR || "/Applications/Xcode.app/Contents/Developer";
const hasXcode = fs.existsSync(developerDir);

run(
	"npx",
	[
		"electron-builder",
		"--mac",
		"--arm64",
		"--publish",
		"never",
		"-c.mac.notarize=false",
		"-c.generateUpdatesFilesForAllChannels=true",
	],
	{
		CSC_IDENTITY_AUTO_DISCOVERY: "false",
		LH_EMBED_APP_UPDATE_YML: "1",
		LH_ADHOC_SIGN: "1",
		...(hasXcode ? { DEVELOPER_DIR: developerDir } : {}),
	},
);

const appPath = path.join(DIST, "mac-arm64", `${productName}.app`);
const appContents = path.join(appPath, "Contents");
const appResources = path.join(appContents, "Resources");

// Ensure app-update.yml is baked into the unpacked bundle (electron-builder
// omits it on --publish never) and refresh the ZIP if we added it.
const publish = Array.isArray(builderConfig.publish) ? builderConfig.publish[0] : builderConfig.publish;
const appUpdatePath = path.join(appResources, "app-update.yml");
const zipName = `${productName}-${version}-arm64-mac.zip`;
const dmgName = `${productName}-${version}-arm64.dmg`;
const zipPath = path.join(DIST, zipName);
const dmgPath = path.join(DIST, dmgName);

if (!fs.existsSync(appPath)) {
	console.error(`[build-red-mac] expected app bundle missing: ${appPath}`);
	process.exit(1);
}

if (!fs.existsSync(appUpdatePath)) {
	console.error(`[build-red-mac] expected embedded app-update.yml missing: ${appUpdatePath}`);
	process.exit(1);
}

if (!fs.existsSync(zipPath) || !fs.existsSync(dmgPath)) {
	console.error(`[build-red-mac] expected installers missing in dist/: ${zipName}, ${dmgName}`);
	process.exit(1);
}

// Always write a fresh, exact latest-mac.yml matching the final ZIP & DMG hashes.
const zipStat = fs.statSync(zipPath);
const dmgStat = fs.statSync(dmgPath);
const zipSha = sha512Base64(zipPath);
const dmgSha = sha512Base64(dmgPath);
const latestMac = {
	version,
	files: [
		{ url: zipName, sha512: zipSha, size: zipStat.size },
		{ url: dmgName, sha512: dmgSha, size: dmgStat.size },
	],
	path: zipName,
	sha512: zipSha,
	releaseDate: new Date().toISOString(),
};
const latestMacPath = path.join(DIST, "latest-mac.yml");
fs.writeFileSync(latestMacPath, yaml.dump(latestMac, { lineWidth: -1 }), "utf8");
console.log(`[build-red-mac] wrote ${path.relative(ROOT, latestMacPath)} (v${version})`);

// Run packaged provider smoke under both host Node and packaged Electron.
const payload = path.join(appResources, "server", "standalone");
const runtime = path.join(appContents, "MacOS", productName);
run(process.execPath, ["scripts/smoke-provider-runtime.mjs", "--standalone", payload]);
run(process.execPath, ["scripts/smoke-provider-runtime.mjs", "--standalone", payload, "--runtime", runtime]);

console.log(`\n[build-red-mac] Ready:`);
console.log(`  App:  ${appPath}`);
console.log(`  DMG:  ${dmgPath}`);
console.log(`  ZIP:  ${zipPath}`);
console.log(`  Feed: ${latestMacPath}`);
