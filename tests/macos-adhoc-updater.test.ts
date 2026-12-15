import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const yaml = require("js-yaml") as { dump(obj: unknown): string };
const updater = require("../electron/macos-adhoc-updater.cjs") as {
	resolveMacAppBundlePath: (execPath: string) => string | null;
	resolveUpdateFeed: (opts?: Record<string, unknown>) => { kind: string; baseUrl?: string; owner?: string; repo?: string };
	manifestUrlForFeed: (feed: { kind: string; baseUrl?: string; owner?: string; repo?: string }) => string;
	assetUrlsForFeed: (feed: { kind: string; baseUrl?: string; owner?: string; repo?: string }, filename: string) => string[];
	parseLatestMacYaml: (source: string) => { version: string; filename: string; sha512: string; size: number | null };
	createMacOsAdhocUpdater: (opts: Record<string, unknown>) => {
		autoDownload: boolean;
		autoInstallOnAppQuit: boolean;
		logger: Record<string, (msg: string) => void>;
		on: (event: string, cb: (...args: unknown[]) => void) => void;
		setFeedURL: (opts: { provider?: string; url?: string; owner?: string; repo?: string }) => void;
		checkForUpdates: () => Promise<unknown>;
		quitAndInstall: () => void;
		installOnQuitIfPending: () => boolean;
		_getStaged: () => { version: string; appPath: string; stageRoot: string } | null;
	};
};

function makeFakeBundle(dir: string, { name = "LearnHarness Red.app", bundleId = "com.manyakaistha.learnharness.red", version = "0.9.0", marker = "v1" } = {}) {
	const appPath = path.join(dir, name);
	const contents = path.join(appPath, "Contents");
	const macos = path.join(contents, "MacOS");
	fs.mkdirSync(macos, { recursive: true });
	const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleIdentifier</key>
	<string>${bundleId}</string>
	<key>CFBundleShortVersionString</key>
	<string>${version}</string>
</dict>
</plist>
`;
	fs.writeFileSync(path.join(contents, "Info.plist"), plist, "utf8");
	fs.writeFileSync(path.join(contents, "marker.txt"), marker, "utf8");
	return appPath;
}

function sha512Base64(filePath: string) {
	return crypto.createHash("sha512").update(fs.readFileSync(filePath)).digest("base64");
}

function withServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
	return new Promise((resolve, reject) => {
		const server = http.createServer(handler);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				reject(new Error("unexpected address"));
				return;
			}
			resolve({
				url: `http://127.0.0.1:${addr.port}`,
				close: () => new Promise((done) => server.close(() => done())),
			});
		});
		server.on("error", reject);
	});
}

describe("macOS ad-hoc updater helpers", () => {
	it("resolves enclosing .app bundle path and builds GitHub feed URLs with dot fallback", () => {
		assert.equal(
			updater.resolveMacAppBundlePath("/Applications/LearnHarness Red.app/Contents/MacOS/LearnHarness Red"),
			"/Applications/LearnHarness Red.app",
		);
		assert.equal(updater.resolveMacAppBundlePath("/usr/local/bin/node"), null);

		const gh = updater.resolveUpdateFeed({});
		assert.deepEqual(gh, { kind: "github", owner: "manyakaistha", repo: "ActuallyLearnHarness" });
		assert.equal(
			updater.manifestUrlForFeed(gh),
			"https://github.com/manyakaistha/ActuallyLearnHarness/releases/latest/download/latest-mac.yml",
		);
		assert.deepEqual(updater.assetUrlsForFeed(gh, "LearnHarness Red-0.9.1-arm64-mac.zip"), [
			"https://github.com/manyakaistha/ActuallyLearnHarness/releases/latest/download/LearnHarness%20Red-0.9.1-arm64-mac.zip",
			"https://github.com/manyakaistha/ActuallyLearnHarness/releases/latest/download/LearnHarness.Red-0.9.1-arm64-mac.zip",
		]);
	});

	it("rejects non-HTTPS non-loopback feeds and path-traversal ZIP filenames", () => {
		assert.throws(() => updater.resolveUpdateFeed({ feedOverride: "http://example.com/updates" }), /Refusing non-HTTPS/);
		assert.throws(
			() => updater.parseLatestMacYaml(yaml.dump({ version: "0.9.1", files: [{ url: "../evil.zip", sha512: "abc" }] })),
			/Unsafe update asset filename/,
		);
		assert.throws(
			() => updater.parseLatestMacYaml(yaml.dump({ version: "not-a-semver", files: [{ url: "ok.zip", sha512: "abc" }] })),
			/Invalid update version/,
		);
	});
});

describe("macOS ad-hoc updater end-to-end", { skip: process.platform !== "darwin" }, () => {
	it("reports up-to-date when feed matches current version and rejects SHA-512 mismatches", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-adhoc-upd-"));
		const installDir = path.join(tmp, "Applications");
		const userDataDir = path.join(tmp, "userData");
		fs.mkdirSync(installDir, { recursive: true });
		fs.mkdirSync(userDataDir, { recursive: true });
		const installed = makeFakeBundle(installDir, { version: "0.9.0", marker: "installed-0.9.0" });

		let manifestYaml = yaml.dump({
			version: "0.9.0",
			files: [{ url: "LearnHarness Red-0.9.0-arm64-mac.zip", sha512: "aaaa", size: 4 }],
		});
		const server = await withServer((req, res) => {
			if (req.url === "/latest-mac.yml") {
				res.writeHead(200, { "content-type": "text/yaml" });
				res.end(manifestYaml);
				return;
			}
			res.writeHead(200, { "content-type": "application/zip" });
			res.end(Buffer.from("corrupted-zip"));
		});

		try {
			const events: string[] = [];
			const instance = updater.createMacOsAdhocUpdater({
				currentVersion: "0.9.0",
				bundlePath: installed,
				userDataDir,
				feedOverride: server.url,
			});
			instance.on("checking-for-update", () => events.push("checking"));
			instance.on("update-not-available", () => events.push("up-to-date"));
			instance.on("update-available", () => events.push("downloading"));
			instance.on("error", () => events.push("error"));

			await instance.checkForUpdates();
			assert.deepEqual(events, ["checking", "up-to-date"]);

			events.length = 0;
			manifestYaml = yaml.dump({
				version: "0.9.1",
				files: [{ url: "LearnHarness Red-0.9.1-arm64-mac.zip", sha512: "expected-different-hash", size: 13 }],
			});
			await assert.rejects(() => instance.checkForUpdates(), /SHA-512 mismatch/);
			assert.deepEqual(events, ["checking", "downloading", "error"]);
			assert.equal(instance._getStaged(), null);
		} finally {
			await server.close();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("downloads, verifies SHA-512 & Info.plist, stages, and atomically swaps the installed .app bundle after PID exit", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-adhoc-swap-"));
		const installDir = path.join(tmp, "Applications");
		const buildDir = path.join(tmp, "build");
		const userDataDir = path.join(tmp, "userData");
		fs.mkdirSync(installDir, { recursive: true });
		fs.mkdirSync(buildDir, { recursive: true });
		fs.mkdirSync(path.join(userDataDir, "logs"), { recursive: true });

		const installed = makeFakeBundle(installDir, { version: "0.9.0", marker: "old-0.9.0" });
		const nextBundle = makeFakeBundle(buildDir, { version: "0.9.1", marker: "new-0.9.1" });
		const zipName = "LearnHarness Red-0.9.1-arm64-mac.zip";
		const zipPath = path.join(tmp, zipName);
		execFileSync("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", nextBundle, zipPath]);
		const zipBytes = fs.readFileSync(zipPath);
		const manifestYaml = yaml.dump({
			version: "0.9.1",
			files: [{ url: zipName, sha512: sha512Base64(zipPath), size: zipBytes.length }],
			path: zipName,
			sha512: sha512Base64(zipPath),
		});

		const server = await withServer((req, res) => {
			if (req.url === "/latest-mac.yml") {
				res.writeHead(200, { "content-type": "text/yaml" });
				res.end(manifestYaml);
				return;
			}
			if (req.url === `/${encodeURIComponent(zipName)}`) {
				res.writeHead(200, { "content-type": "application/zip" });
				res.end(zipBytes);
				return;
			}
			res.writeHead(404);
			res.end("not found");
		});

		// Spawn a short-lived dummy process whose PID the swap helper waits for.
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 60000)"], { stdio: "ignore" });
		try {
			const events: Array<[string, unknown?]> = [];
			const instance = updater.createMacOsAdhocUpdater({
				currentVersion: "0.9.0",
				bundlePath: installed,
				userDataDir,
				feedOverride: server.url,
				pid: sleeper.pid!,
				logFile: path.join(userDataDir, "logs", "main.log"),
			});
			instance.on("checking-for-update", () => events.push(["checking"]));
			instance.on("update-available", (info) => events.push(["downloading", (info as { version?: string })?.version]));
			instance.on("update-downloaded", (info) => events.push(["downloaded", (info as { version?: string })?.version]));

			await instance.checkForUpdates();
			assert.deepEqual(events, [["checking"], ["downloading", "0.9.1"], ["downloaded", "0.9.1"]]);
			assert.ok(instance._getStaged()?.appPath && fs.existsSync(instance._getStaged()!.appPath));

			// Trigger install-on-quit (relaunch=false so test doesn't launch Finder/open).
			assert.equal(instance.installOnQuitIfPending(), true);
			// While dummy PID is still alive, old bundle must remain untouched.
			assert.equal(fs.readFileSync(path.join(installed, "Contents", "marker.txt"), "utf8"), "old-0.9.0");

			// Terminate dummy PID and wait for the atomic swapper to replace the bundle.
			sleeper.kill("SIGTERM");
			const deadline = Date.now() + 8_000;
			let marker = "";
			while (Date.now() < deadline) {
				try {
					marker = fs.readFileSync(path.join(installed, "Contents", "marker.txt"), "utf8");
					if (marker === "new-0.9.1") break;
				} catch { /* mid-swap */ }
				await new Promise((r) => setTimeout(r, 100));
			}
			assert.equal(marker, "new-0.9.1");
			const newVersion = execFileSync(
				"/usr/libexec/PlistBuddy",
				["-c", "Print :CFBundleShortVersionString", path.join(installed, "Contents", "Info.plist")],
				{ encoding: "utf8" },
			).trim();
			assert.equal(newVersion, "0.9.1");
			assert.equal(fs.existsSync(path.join(userDataDir, "pending-update")), false, "staging dir cleaned up after swap");
		} finally {
			try { sleeper.kill("SIGKILL"); } catch { /* already exited */ }
			await server.close();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
