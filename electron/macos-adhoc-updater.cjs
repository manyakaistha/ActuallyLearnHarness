"use strict";

/**
 * macOS auto-updater for ad-hoc signed personal builds (LearnHarness Red).
 *
 * Squirrel.Mac (used by electron-updater on macOS) refuses to update bundles
 * that lack a Developer ID Application code signature. When LearnHarness Red
 * is built locally without a paid Apple Developer ID certificate, this module
 * provides the exact EventEmitter surface electron/main.cjs expects:
 *   - events: checking-for-update, update-available, update-not-available,
 *             update-downloaded, error
 *   - methods: checkForUpdates(), quitAndInstall(), setFeedURL(),
 *              installOnQuitIfPending()
 *   - properties: autoDownload, autoInstallOnAppQuit, logger
 *
 * Security & integrity invariants:
 *   - Only HTTPS GitHub Releases feeds are fetched in production; HTTP is
 *     permitted exclusively for loopback LH_UPDATE_FEED test drills.
 *   - Feed filenames must be bare .zip basenames (no slashes or traversal).
 *   - Downloaded archives are verified against the exact base64 SHA-512
 *     digest (and byte size when declared) in latest-mac.yml before extraction.
 *   - Extracted bundles are verified for matching CFBundleIdentifier and
 *     CFBundleShortVersionString before staging.
 *   - All external commands run via execFile/spawn without a shell, and the
 *     post-exit atomic swapper receives all paths strictly as positional args.
 */

const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { execFile, execFileSync, spawn } = require("node:child_process");
const yaml = require("js-yaml");
const semver = require("semver");

const DEFAULT_GITHUB_OWNER = "manyakaistha";
const DEFAULT_GITHUB_REPO = "ActuallyLearnHarness";
const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 8;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_ZIP_BYTES = 1500 * 1024 * 1024; // 1.5 GiB hard cap
const BARE_ZIP_NAME = /^[A-Za-z0-9._ -]+\.zip$/;

const SWAP_SCRIPT = [
	"set -eu",
	'OLD_PID="$1"',
	'TARGET_APP="$2"',
	'STAGED_APP="$3"',
	'STAGE_ROOT="$4"',
	'RELAUNCH="$5"',
	'LOG_FILE="$6"',
	'BACKUP_APP="${TARGET_APP}.prev-update.$$"',
	'log_msg() { printf "[%s] updater-swap: %s\\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$LOG_FILE" 2>/dev/null || true; }',
	'log_msg "waiting for pid $OLD_PID to exit"',
	"i=0",
	'while kill -0 "$OLD_PID" 2>/dev/null; do',
	"  i=$((i + 1))",
	'  if [ "$i" -ge 150 ]; then',
	'    log_msg "timed out waiting for pid $OLD_PID"',
	"    exit 1",
	"  fi",
	"  sleep 0.1",
	"done",
	'if [ ! -d "$STAGED_APP" ]; then',
	'  log_msg "staged app missing: $STAGED_APP"',
	"  exit 1",
	"fi",
	'if [ -e "$TARGET_APP" ]; then',
	'  mv "$TARGET_APP" "$BACKUP_APP"',
	"fi",
	'if mv "$STAGED_APP" "$TARGET_APP"; then',
	'  log_msg "installed update to $TARGET_APP"',
	'  rm -rf "$BACKUP_APP" "$STAGE_ROOT" 2>/dev/null || true',
	'  if [ "$RELAUNCH" = "1" ]; then',
	'    log_msg "relaunching $TARGET_APP"',
	'    open -n "$TARGET_APP" 2>/dev/null || open "$TARGET_APP" 2>/dev/null || true',
	"  fi",
	"else",
	'  log_msg "swap failed; restoring backup"',
	'  if [ -e "$BACKUP_APP" ] && [ ! -e "$TARGET_APP" ]; then',
	'    mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true',
	"  fi",
	"  exit 1",
	"fi",
].join("\n");

function resolveMacAppBundlePath(execPath) {
	if (!execPath || typeof execPath !== "string") return null;
	let cur = path.resolve(execPath);
	while (cur && cur !== path.dirname(cur)) {
		if (cur.endsWith(".app")) return cur;
		cur = path.dirname(cur);
	}
	return null;
}

function isAdhocSignedMacApp(bundlePath, execFileSyncImpl = execFileSync) {
	if (process.env.LH_FORCE_ADHOC_UPDATER === "1") return true;
	if (process.platform !== "darwin" || !bundlePath) return false;
	try {
		execFileSyncImpl("codesign", ["-dvv", bundlePath], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 5_000,
		});
		// codesign -dvv prints signature details to stderr even on exit 0;
		// spawnSync is clearer, so fall through only if execFileSync succeeded
		// without throwing (we re-check via stderr below using a helper).
	} catch (err) {
		const output = `${err?.stdout ?? ""}\n${err?.stderr ?? ""}`;
		if (/Signature=adhoc|TeamIdentifier=not set|code object is not signed/i.test(output)) return true;
		if (/Authority=Developer ID Application:/i.test(output) && !/TeamIdentifier=not set/i.test(output)) return false;
		// Unknown codesign failure: don't silently assume Developer ID.
		return true;
	}
	// If execFileSync succeeded without throwing, inspect stderr using spawnSync.
	try {
		const { spawnSync } = require("node:child_process");
		const res = spawnSync("codesign", ["-dvv", bundlePath], { encoding: "utf8", timeout: 5_000 });
		const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
		if (/Signature=adhoc|TeamIdentifier=not set|code object is not signed/i.test(output)) return true;
		if (/Authority=Developer ID Application:/i.test(output) && !/TeamIdentifier=not set/i.test(output)) return false;
		return true;
	} catch {
		return true;
	}
}

function assertAllowedFeedUrl(rawUrl) {
	const parsed = new URL(rawUrl);
	if (parsed.protocol === "https:") return parsed;
	if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1")) {
		return parsed;
	}
	throw new Error(`Refusing non-HTTPS update URL: ${parsed.origin}`);
}

function resolveUpdateFeed({ resourcesPath, feedOverride, defaultOwner = DEFAULT_GITHUB_OWNER, defaultRepo = DEFAULT_GITHUB_REPO } = {}) {
	if (feedOverride) {
		const normalized = feedOverride.replace(/\/+$/, "");
		assertAllowedFeedUrl(normalized);
		return { kind: "generic", baseUrl: normalized };
	}
	if (resourcesPath) {
		const updateYml = path.join(resourcesPath, "app-update.yml");
		try {
			if (fs.existsSync(updateYml)) {
				const parsed = yaml.load(fs.readFileSync(updateYml, "utf8"));
				if (parsed && typeof parsed === "object" && parsed.provider === "github" && typeof parsed.owner === "string" && typeof parsed.repo === "string") {
					return { kind: "github", owner: parsed.owner, repo: parsed.repo };
				}
				if (parsed && typeof parsed === "object" && parsed.provider === "generic" && typeof parsed.url === "string") {
					const normalized = parsed.url.replace(/\/+$/, "");
					assertAllowedFeedUrl(normalized);
					return { kind: "generic", baseUrl: normalized };
				}
			}
		} catch {
			/* fall back to baked GitHub repo */
		}
	}
	return { kind: "github", owner: defaultOwner, repo: defaultRepo };
}

function manifestUrlForFeed(feed) {
	if (feed.kind === "generic") return `${feed.baseUrl}/latest-mac.yml`;
	return `https://github.com/${encodeURIComponent(feed.owner)}/${encodeURIComponent(feed.repo)}/releases/latest/download/latest-mac.yml`;
}

function assetUrlsForFeed(feed, filename) {
	if (feed.kind === "generic") return [`${feed.baseUrl}/${encodeURIComponent(filename)}`];
	const base = `https://github.com/${encodeURIComponent(feed.owner)}/${encodeURIComponent(feed.repo)}/releases/latest/download`;
	const primary = `${base}/${encodeURIComponent(filename)}`;
	// GitHub Releases replaces spaces in uploaded asset filenames with dots.
	if (filename.includes(" ")) {
		return [primary, `${base}/${encodeURIComponent(filename.replace(/ /g, "."))}`];
	}
	return [primary];
}

function parseLatestMacYaml(source) {
	const data = yaml.load(source);
	if (!data || typeof data !== "object") throw new Error("Invalid latest-mac.yml payload");
	const version = typeof data.version === "string" ? data.version.trim() : "";
	if (!semver.valid(version)) throw new Error(`Invalid update version in latest-mac.yml: ${version || "(empty)"}`);

	const files = Array.isArray(data.files) ? data.files : [];
	let zipEntry = files.find((f) => f && typeof f === "object" && typeof f.url === "string" && f.url.endsWith(".zip"));
	if (!zipEntry && typeof data.path === "string" && data.path.endsWith(".zip")) {
		zipEntry = { url: data.path, sha512: data.sha512, size: data.size };
	}
	if (!zipEntry || typeof zipEntry.url !== "string") {
		throw new Error("latest-mac.yml does not list a macOS .zip update asset");
	}
	const filename = zipEntry.url.trim();
	if (!BARE_ZIP_NAME.test(filename) || filename.includes("..")) {
		throw new Error(`Unsafe update asset filename: ${filename}`);
	}
	const sha512 = typeof zipEntry.sha512 === "string" ? zipEntry.sha512.trim() : "";
	if (!sha512) throw new Error("latest-mac.yml is missing a sha512 digest for the update ZIP");
	const size = typeof zipEntry.size === "number" && Number.isInteger(zipEntry.size) && zipEntry.size > 0 ? zipEntry.size : null;
	return { version, filename, sha512, size };
}

function httpGetStream(rawUrl, { timeoutMs = REQUEST_TIMEOUT_MS, redirectsLeft = MAX_REDIRECTS } = {}) {
	return new Promise((resolve, reject) => {
		let parsed;
		try {
			parsed = assertAllowedFeedUrl(rawUrl);
		} catch (err) {
			reject(err);
			return;
		}
		const client = parsed.protocol === "https:" ? https : http;
		const req = client.get(
			parsed,
			{
				headers: {
					"User-Agent": "LearnHarness-Red-Updater",
					Accept: "*/*",
				},
			},
			(res) => {
				const status = res.statusCode ?? 0;
				if (status >= 300 && status < 400 && res.headers.location) {
					res.resume();
					if (redirectsLeft <= 0) {
						reject(new Error(`Too many redirects fetching ${parsed.href}`));
						return;
					}
					const next = new URL(res.headers.location, parsed).href;
					httpGetStream(next, { timeoutMs, redirectsLeft: redirectsLeft - 1 }).then(resolve, reject);
					return;
				}
				if (status < 200 || status >= 300) {
					res.resume();
					const err = new Error(`HTTP ${status} fetching ${parsed.href}`);
					err.statusCode = status;
					reject(err);
					return;
				}
				resolve(res);
			},
		);
		req.setTimeout(timeoutMs, () => {
			req.destroy(new Error(`Timed out fetching ${parsed.href}`));
		});
		req.on("error", reject);
	});
}

async function fetchText(rawUrl) {
	const res = await httpGetStream(rawUrl, { timeoutMs: REQUEST_TIMEOUT_MS });
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		res.on("data", (chunk) => {
			total += chunk.length;
			if (total > MAX_MANIFEST_BYTES) {
				res.destroy(new Error("Update manifest exceeds size limit"));
				return;
			}
			chunks.push(chunk);
		});
		res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		res.on("error", reject);
	});
}

async function downloadAndVerifyZip(urls, destPath, expectedSha512, expectedSize) {
	let lastErr = null;
	for (const url of urls) {
		try {
			const res = await httpGetStream(url, { timeoutMs: DOWNLOAD_TIMEOUT_MS });
			const partPath = `${destPath}.part`;
			const hash = crypto.createHash("sha512");
			let bytes = 0;
			await new Promise((resolve, reject) => {
				const out = fs.createWriteStream(partPath, { mode: 0o600 });
				const fail = (err) => {
					res.destroy();
					out.destroy();
					try { fs.unlinkSync(partPath); } catch { /* ignore */ }
					reject(err);
				};
				res.on("data", (chunk) => {
					bytes += chunk.length;
					if (bytes > MAX_ZIP_BYTES) {
						fail(new Error("Update archive exceeds size limit"));
						return;
					}
					hash.update(chunk);
				});
				res.on("error", fail);
				out.on("error", fail);
				out.on("finish", resolve);
				res.pipe(out);
			});
			const actualSha512 = hash.digest("base64");
			if (actualSha512 !== expectedSha512) {
				try { fs.unlinkSync(partPath); } catch { /* ignore */ }
				throw new Error(`SHA-512 mismatch for ${path.basename(destPath)}`);
			}
			if (expectedSize !== null && bytes !== expectedSize) {
				try { fs.unlinkSync(partPath); } catch { /* ignore */ }
				throw new Error(`Size mismatch for ${path.basename(destPath)}: expected ${expectedSize}, got ${bytes}`);
			}
			fs.renameSync(partPath, destPath);
			return { bytes, url };
		} catch (err) {
			lastErr = err;
			// Only fall back to the dot-normalized GitHub asset name on 404.
			if (err?.statusCode !== 404) throw err;
		}
	}
	throw lastErr ?? new Error("Failed to download update archive");
}

function execFileAsync(cmd, args, opts = {}) {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, opts, (err, stdout, stderr) => {
			if (err) {
				err.stdout = stdout;
				err.stderr = stderr;
				reject(err);
				return;
			}
			resolve({ stdout, stderr });
		});
	});
}

async function readPlistValue(plistPath, key) {
	const { stdout } = await execFileAsync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, plistPath], {
		encoding: "utf8",
		timeout: 5_000,
	});
	return stdout.trim();
}

function ensureTargetWritable(bundlePath) {
	if (!bundlePath || !bundlePath.endsWith(".app")) {
		throw new Error("Cannot locate installed .app bundle path");
	}
	const parent = path.dirname(bundlePath);
	fs.accessSync(parent, fs.constants.W_OK);
	fs.accessSync(bundlePath, fs.constants.W_OK);
}

async function extractAndVerifyBundle(zipPath, extractDir, { expectedBundleId, expectedVersion }) {
	fs.mkdirSync(extractDir, { recursive: true });
	await execFileAsync("ditto", ["-xk", zipPath, extractDir], { timeout: 5 * 60 * 1000 });
	const entries = fs.readdirSync(extractDir).filter((name) => name.endsWith(".app") && !name.startsWith("._"));
	if (entries.length !== 1) {
		throw new Error(`Expected 1 .app bundle in update archive, found ${entries.length}`);
	}
	const appPath = path.join(extractDir, entries[0]);
	const plistPath = path.join(appPath, "Contents", "Info.plist");
	if (!fs.existsSync(plistPath)) {
		throw new Error("Extracted update bundle is missing Contents/Info.plist");
	}
	const bundleId = await readPlistValue(plistPath, "CFBundleIdentifier");
	if (expectedBundleId && bundleId !== expectedBundleId) {
		throw new Error(`Bundle identifier mismatch: expected ${expectedBundleId}, got ${bundleId}`);
	}
	const bundleVersion = await readPlistValue(plistPath, "CFBundleShortVersionString");
	if (bundleVersion !== expectedVersion) {
		throw new Error(`Bundle version mismatch: expected ${expectedVersion}, got ${bundleVersion}`);
	}
	try {
		await execFileAsync("xattr", ["-dr", "com.apple.quarantine", appPath], { timeout: 10_000 });
	} catch {
		/* quarantine xattr may not be present */
	}
	return appPath;
}

function spawnSwapHelper({ pid, targetApp, stagedApp, stageRoot, relaunch, logFile }) {
	const child = spawn(
		"/bin/sh",
		["-c", SWAP_SCRIPT, "--", String(pid), targetApp, stagedApp, stageRoot, relaunch ? "1" : "0", logFile || "/dev/null"],
		{ detached: true, stdio: "ignore" },
	);
	child.unref();
	return child;
}

function createMacOsAdhocUpdater({
	currentVersion,
	bundlePath,
	userDataDir,
	resourcesPath,
	expectedBundleId = "com.manyakaistha.learnharness.red",
	logFile = null,
	quitApp = () => {},
	pid = process.pid,
	feedOverride = null,
	defaultOwner = DEFAULT_GITHUB_OWNER,
	defaultRepo = DEFAULT_GITHUB_REPO,
} = {}) {
	const emitter = new EventEmitter();
	let feed = resolveUpdateFeed({ resourcesPath, feedOverride, defaultOwner, defaultRepo });
	let inFlight = null;
	let staged = null; // { version, appPath, stageRoot }
	let installDispatched = false;

	const logInfo = (msg) => emitter.logger?.info?.(msg);
	const logError = (msg) => emitter.logger?.error?.(msg);

	emitter.autoDownload = true;
	emitter.autoInstallOnAppQuit = true;
	emitter.logger = {
		info: () => {},
		warn: () => {},
		debug: () => {},
		error: () => {},
	};

	emitter.setFeedURL = (opts) => {
		if (opts && typeof opts.url === "string") {
			feed = resolveUpdateFeed({ feedOverride: opts.url, defaultOwner, defaultRepo });
		} else if (opts && opts.provider === "github" && opts.owner && opts.repo) {
			feed = { kind: "github", owner: opts.owner, repo: opts.repo };
		}
	};

	emitter.checkForUpdates = () => {
		if (inFlight) return inFlight;
		inFlight = (async () => {
			try {
				emitter.emit("checking-for-update");
				const manifestUrl = manifestUrlForFeed(feed);
				logInfo(`checking ad-hoc macOS feed: ${manifestUrl}`);
				const rawYaml = await fetchText(manifestUrl);
				const info = parseLatestMacYaml(rawYaml);
				if (!semver.gt(info.version, currentVersion)) {
					logInfo(`up-to-date (current=${currentVersion}, latest=${info.version})`);
					emitter.emit("update-not-available", { version: info.version });
					return { updateInfo: info };
				}
				if (staged && staged.version === info.version && fs.existsSync(staged.appPath)) {
					logInfo(`version ${info.version} already staged`);
					emitter.emit("update-downloaded", { version: info.version });
					return { updateInfo: info };
				}

				ensureTargetWritable(bundlePath);
				emitter.emit("update-available", { version: info.version });
				logInfo(`update available: ${currentVersion} -> ${info.version} (${info.filename})`);

				if (!emitter.autoDownload) {
					return { updateInfo: info };
				}

				const pendingRoot = path.join(userDataDir, "pending-update");
				fs.rmSync(pendingRoot, { recursive: true, force: true });
				const stageDir = path.join(pendingRoot, info.version);
				fs.mkdirSync(stageDir, { recursive: true });
				const zipPath = path.join(stageDir, info.filename);
				const extractDir = path.join(stageDir, "extracted");

				const urls = assetUrlsForFeed(feed, info.filename);
				const { bytes, url: usedUrl } = await downloadAndVerifyZip(urls, zipPath, info.sha512, info.size);
				logInfo(`downloaded and verified ${info.filename} (${bytes} bytes from ${usedUrl})`);

				const appPath = await extractAndVerifyBundle(zipPath, extractDir, {
					expectedBundleId,
					expectedVersion: info.version,
				});
				try { fs.unlinkSync(zipPath); } catch { /* ignore */ }

				staged = { version: info.version, appPath, stageRoot: pendingRoot };
				logInfo(`staged LearnHarness Red ${info.version} at ${appPath}`);
				emitter.emit("update-downloaded", { version: info.version });
				return { updateInfo: info };
			} catch (err) {
				logError(`ad-hoc macOS update failed: ${err?.message ?? err}`);
				emitter.emit("error", err);
				throw err;
			} finally {
				inFlight = null;
			}
		})();
		return inFlight;
	};

	const dispatchSwap = ({ relaunch }) => {
		if (installDispatched || !staged) return false;
		if (!fs.existsSync(staged.appPath)) {
			logError(`staged app no longer exists at ${staged.appPath}`);
			return false;
		}
		ensureTargetWritable(bundlePath);
		installDispatched = true;
		logInfo(`dispatching atomic swap for ${staged.version} (relaunch=${relaunch ? "yes" : "no"})`);
		spawnSwapHelper({
			pid,
			targetApp: bundlePath,
			stagedApp: staged.appPath,
			stageRoot: staged.stageRoot,
			relaunch,
			logFile: logFile || path.join(userDataDir, "logs", "main.log"),
		});
		return true;
	};

	emitter.quitAndInstall = () => {
		try {
			dispatchSwap({ relaunch: true });
		} catch (err) {
			logError(`quitAndInstall swap failed: ${err?.message ?? err}`);
			emitter.emit("error", err);
			return;
		}
		quitApp();
	};

	emitter.installOnQuitIfPending = () => {
		if (!emitter.autoInstallOnAppQuit || !staged || installDispatched) return false;
		try {
			return dispatchSwap({ relaunch: false });
		} catch (err) {
			logError(`install-on-quit swap failed: ${err?.message ?? err}`);
			return false;
		}
	};

	emitter._getStaged = () => staged;
	return emitter;
}

module.exports = {
	DEFAULT_GITHUB_OWNER,
	DEFAULT_GITHUB_REPO,
	resolveMacAppBundlePath,
	isAdhocSignedMacApp,
	resolveUpdateFeed,
	manifestUrlForFeed,
	assetUrlsForFeed,
	parseLatestMacYaml,
	createMacOsAdhocUpdater,
	spawnSwapHelper,
};
