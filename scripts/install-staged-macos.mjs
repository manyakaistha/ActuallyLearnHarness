/** Finalize a separately staged local build. Signature/identity checks MUST
 * finish before either rename; never overwrite executable files in place
 * (macOS can retain their old code-signature page cache). Quit the app first.
 * Usage: node scripts/install-staged-macos.mjs STAGED.app INSTALLED.app BACKUP.app
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const [stage, destination, backup] = process.argv.slice(2).map((value) => path.resolve(value));
if (process.platform !== "darwin" || !stage || !destination || !backup || process.argv.length !== 5) throw new Error("Usage on macOS: install-staged-macos.mjs STAGED.app INSTALLED.app BACKUP.app");
if (new Set([stage, destination, backup]).size !== 3 || [stage, destination, backup].some((value) => !value.endsWith(".app") || path.dirname(value) !== path.dirname(destination))) throw new Error("Stage, destination and backup must be distinct sibling app bundles for atomic replacement.");
try { fs.lstatSync(backup); throw new Error("Backup already exists; refusing to overwrite it."); } catch (error) { if (error.code !== "ENOENT") throw error; }
const info = (bundle, key) => execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", path.join(bundle, "Contents/Info.plist")], { encoding: "utf8" }).trim();
for (const bundle of [stage, destination]) {
	if (!fs.lstatSync(bundle).isDirectory()) throw new Error("Refusing a symlink or non-directory app bundle.");
	execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], { stdio: "pipe" });
}
if (info(stage, "CFBundleIdentifier") !== info(destination, "CFBundleIdentifier")) throw new Error("Staged and installed app identities differ.");
const executable = path.join(destination, "Contents/MacOS", info(destination, "CFBundleExecutable"));
if (execFileSync("/bin/ps", ["-axo", "command"], { encoding: "utf8" }).split("\n").some((line) => line === executable || line.startsWith(`${executable} `))) throw new Error("Quit the installed app before replacing it.");
fs.renameSync(destination, backup);
try { fs.renameSync(stage, destination); }
catch (error) { fs.renameSync(backup, destination); throw error; }
console.log(`Installed verified build: ${destination}\nPrevious build retained: ${backup}`);
