import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const { MIGRATION_MARKER, seedLegacyProfile } = require("../electron/legacy-profile-seed.cjs") as {
	MIGRATION_MARKER: string;
	seedLegacyProfile: (options: {
		userData: string;
		productName: string;
		fsImpl?: typeof fs;
		log?: (line: string) => void;
	}) => { seeded: boolean; copied: string[]; reason: string };
};

describe("legacy LearnHarness profile seeding", () => {
	it("seeds pointer, credentials, and machine-local caches once while leaving existing target state untouched", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-seed-test-"));
		try {
			const legacyDir = path.join(root, "LearnHarness");
			const targetDir = path.join(root, "LearnHarness Red");
			fs.mkdirSync(path.join(legacyDir, "data", "antigravity", "accounts"), { recursive: true });
			fs.mkdirSync(path.join(legacyDir, "data", "dictation", "models"), { recursive: true });

			const pointer = JSON.stringify({ version: 2, dataDir: "/Volumes/Secondary volume/Learn-Harness", storeId: "846ce5a8-e809-4665-b6ed-9cac66e80e7f" });
			fs.writeFileSync(path.join(legacyDir, "data-location.json"), pointer, { mode: 0o600 });
			fs.writeFileSync(path.join(legacyDir, "chatgpt-credentials.json"), '{"activeId":"1"}', { mode: 0o600 });
			fs.writeFileSync(path.join(legacyDir, "github-copilot-credentials.json"), '{"version":1}', { mode: 0o600 });
			fs.writeFileSync(path.join(legacyDir, "auth.json"), '{"OPENAI_API_KEY":"sk-test"}', { mode: 0o600 });
			fs.writeFileSync(path.join(legacyDir, "startup-message-dismissals.json"), '["m1"]', { mode: 0o600 });
			fs.writeFileSync(path.join(legacyDir, "data", "antigravity", "accounts.json"), '{"version":1}');
			fs.writeFileSync(path.join(legacyDir, "data", "dictation", "models", "model.bin"), "bin");
			fs.writeFileSync(path.join(legacyDir, "data", "model-catalog.json"), '{"models":[]}');

			const logs: string[] = [];
			const first = seedLegacyProfile({ userData: targetDir, productName: "LearnHarness Red", log: (l) => logs.push(l) });
			assert.equal(first.seeded, true);
			assert.equal(first.reason, "migrated");
			assert.equal(fs.readFileSync(path.join(targetDir, "data-location.json"), "utf8"), pointer);
			assert.equal(fs.readFileSync(path.join(targetDir, "chatgpt-credentials.json"), "utf8"), '{"activeId":"1"}');
			assert.equal(fs.readFileSync(path.join(targetDir, "github-copilot-credentials.json"), "utf8"), '{"version":1}');
			assert.equal(fs.readFileSync(path.join(targetDir, "auth.json"), "utf8"), '{"OPENAI_API_KEY":"sk-test"}');
			assert.equal(fs.readFileSync(path.join(targetDir, "startup-message-dismissals.json"), "utf8"), '["m1"]');
			assert.equal(fs.readFileSync(path.join(targetDir, "data", "antigravity", "accounts.json"), "utf8"), '{"version":1}');
			assert.equal(fs.readFileSync(path.join(targetDir, "data", "dictation", "models", "model.bin"), "utf8"), "bin");
			assert.equal(fs.readFileSync(path.join(targetDir, "data", "model-catalog.json"), "utf8"), '{"models":[]}');
			assert.ok(fs.existsSync(path.join(targetDir, MIGRATION_MARKER)));
			assert.equal(fs.statSync(path.join(targetDir, "auth.json")).mode & 0o777, 0o600);
			assert.equal(logs.length, 1);

			// User later disconnects ChatGPT or clears data-location.json in LearnHarness Red:
			// a second launch must NOT re-copy from legacy LearnHarness.
			fs.unlinkSync(path.join(targetDir, "data-location.json"));
			fs.unlinkSync(path.join(targetDir, "chatgpt-credentials.json"));
			const second = seedLegacyProfile({ userData: targetDir, productName: "LearnHarness Red" });
			assert.equal(second.seeded, false);
			assert.equal(second.reason, "already-migrated");
			assert.equal(fs.existsSync(path.join(targetDir, "data-location.json")), false);
			assert.equal(fs.existsSync(path.join(targetDir, "chatgpt-credentials.json")), false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("carries over default-location learning data when legacy app had no data-location.json", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-seed-default-"));
		try {
			const legacyDir = path.join(root, "LearnHarness");
			const targetDir = path.join(root, "LearnHarness Red");
			fs.mkdirSync(path.join(legacyDir, "data", "chats"), { recursive: true });
			fs.writeFileSync(path.join(legacyDir, "data", "settings.json"), '{"version":1}');
			fs.writeFileSync(path.join(legacyDir, "data", "chats", "c1.json"), '{"id":"c1"}');

			const result = seedLegacyProfile({ userData: targetDir, productName: "LearnHarness Red" });
			assert.equal(result.seeded, true);
			assert.equal(fs.readFileSync(path.join(targetDir, "data", "settings.json"), "utf8"), '{"version":1}');
			assert.equal(fs.readFileSync(path.join(targetDir, "data", "chats", "c1.json"), "utf8"), '{"id":"c1"}');
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("skips when productName is LearnHarness or userData basename does not match productName", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-seed-skip-"));
		try {
			assert.equal(seedLegacyProfile({ userData: path.join(root, "LearnHarness"), productName: "LearnHarness" }).reason, "same-product");
			assert.equal(seedLegacyProfile({ userData: path.join(root, "LearnHarness Red-dev"), productName: "LearnHarness Red" }).reason, "unexpected-userdata");
			assert.equal(seedLegacyProfile({ userData: path.join(root, "LearnHarness Red"), productName: "LearnHarness Red" }).reason, "no-legacy-profile");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
