// electron-builder afterPack hook — mac only.
//
// WHY (owner ruling 2026-10-13): mac.icon is the Icon Composer document
// (build/icon.icon); actool compiles it into Assets.car (the macOS 26
// Liquid Glass render) PLUS a backwards-compat icns — but actool's
// fallback icns caps at 256px (known actool behavior), which looks soft
// at Finder/Launchpad sizes on pre-Tahoe macOS. This hook swaps in the
// hand-packed full-res build/icon.icns (all 10 entries, 16→1024, packed
// via iconutil from the design's PNG exports) AFTER packaging and BEFORE
// signing, so:
//
//   macOS 26+  → Assets.car (CFBundleIconName) — true layered glass icon;
//   older mac  → icon.icns (CFBundleIconFile) — today's full-res flatten.
//
// Windows/Linux builds return immediately (their icons are static files:
// build/icon.ico / build/icon.png).
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

module.exports = async function afterPack(context) {
	if (context.electronPlatformName !== "darwin") return;
	const appBundle = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
	const target = path.join(appBundle, "Contents", "Resources", "icon.icns");
	const source = path.join(context.packager.info.projectDir, "build", "icon.icns");
	fs.copyFileSync(source, target);
	console.log(`[after-pack] pre-Tahoe fallback icns (full-res) → ${target}`);

	// Local LearnHarness Red builds run with --publish never, which makes
	// electron-builder skip app-update.yml. When LH_EMBED_APP_UPDATE_YML=1,
	// write it here (before signing, zipping, and DMG creation) so both the
	// DMG and updater ZIP embed the exact GitHub Releases feed config.
	if (process.env.LH_EMBED_APP_UPDATE_YML === "1") {
		const updateYmlPath = path.join(appBundle, "Contents", "Resources", "app-update.yml");
		if (!fs.existsSync(updateYmlPath)) {
			const publish = context.packager.config?.publish;
			const first = Array.isArray(publish) ? publish[0] : publish;
			if (first && first.provider === "github" && first.owner && first.repo) {
				const pkgName = context.packager.appInfo.name || "learnharness";
				const content = `provider: github\nowner: ${first.owner}\nrepo: ${first.repo}\nupdaterCacheDirName: ${pkgName}-updater\n`;
				fs.writeFileSync(updateYmlPath, content, "utf8");
				console.log(`[after-pack] embedded GitHub update feed → ${updateYmlPath}`);
			}
		}
	}

	// When building locally without a Developer ID cert (LH_ADHOC_SIGN=1),
	// apply a clean deep ad-hoc signature binding CFBundleIdentifier so macOS
	// TCC permissions and Gatekeeper see com.manyakaistha.learnharness.red
	// rather than Electron's linker-signed placeholder.
	if (process.env.LH_ADHOC_SIGN === "1") {
		execFileSync("codesign", ["--force", "--deep", "--sign", "-", appBundle], { stdio: "inherit" });
		console.log(`[after-pack] ad-hoc signed bundle → ${appBundle}`);
	}
};
