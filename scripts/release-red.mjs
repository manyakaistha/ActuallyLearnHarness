#!/usr/bin/env node
/**
 * Build (unless --skip-build) and publish a LearnHarness Red macOS arm64
 * release to GitHub Releases on manyakaistha/ActuallyLearnHarness so all
 * installed LearnHarness Red copies receive the in-app auto-update banner.
 *
 * Usage:
 *   npm run desktop:release:red
 *   node scripts/release-red.mjs --skip-build [--notes "Release notes..."]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import yaml from "js-yaml";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const builderConfig = yaml.load(fs.readFileSync(path.join(ROOT, "electron-builder.yml"), "utf8"));
const publish = Array.isArray(builderConfig.publish) ? builderConfig.publish[0] : builderConfig.publish;
const repo = `${publish.owner}/${publish.repo}`;
const version = pkg.version;
const tag = `v${version}`;
const productName = builderConfig.productName ?? pkg.productName ?? "LearnHarness Red";

const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const notesIdx = args.indexOf("--notes");
const customNotes = notesIdx !== -1 ? args[notesIdx + 1] : null;

function run(cmd, cmdArgs) {
	console.log(`[release-red] $ ${cmd} ${cmdArgs.join(" ")}`);
	const res = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: "inherit" });
	if (res.status !== 0) {
		console.error(`[release-red] command failed with exit ${res.status ?? "signal"}`);
		process.exit(res.status ?? 1);
	}
}

if (!skipBuild) {
	run(process.execPath, ["scripts/build-red-mac.mjs"]);
}

const zipPath = path.join(DIST, `${productName}-${version}-arm64-mac.zip`);
const dmgPath = path.join(DIST, `${productName}-${version}-arm64.dmg`);
const feedPath = path.join(DIST, "latest-mac.yml");
const assets = [zipPath, dmgPath, feedPath];
for (const optional of [`${zipPath}.blockmap`, `${dmgPath}.blockmap`]) {
	if (fs.existsSync(optional)) assets.push(optional);
}
for (const required of [zipPath, dmgPath, feedPath]) {
	if (!fs.existsSync(required)) {
		console.error(`[release-red] missing required release asset: ${required}`);
		process.exit(1);
	}
}

const feed = yaml.load(fs.readFileSync(feedPath, "utf8"));
if (feed?.version !== version) {
	console.error(`[release-red] latest-mac.yml version (${feed?.version}) does not match package.json (${version})`);
	process.exit(1);
}

const existing = spawnSync("gh", ["release", "view", tag, "-R", repo], { cwd: ROOT, stdio: "ignore" });
const notes = customNotes ?? `LearnHarness Red ${version} (macOS Apple Silicon).\n\nInstalled copies of LearnHarness Red will detect this release automatically via **Settings → General → Check for updates** or on next launch.`;

if (existing.status === 0) {
	console.log(`[release-red] updating existing release ${tag} on ${repo}`);
	run("gh", ["release", "upload", tag, ...assets, "--clobber", "-R", repo]);
	run("gh", ["release", "edit", tag, "--draft=false", "--latest", "--title", `LearnHarness Red ${version}`, "--notes", notes, "-R", repo]);
} else {
	console.log(`[release-red] creating published release ${tag} on ${repo}`);
	run("gh", ["release", "create", tag, ...assets, "-R", repo, "--title", `LearnHarness Red ${version}`, "--notes", notes, "--latest"]);
}

console.log(`\n[release-red] Published https://github.com/${repo}/releases/tag/${tag}`);
