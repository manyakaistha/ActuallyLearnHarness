/** Seed and drive the real slash-command UI using an isolated LH_DATA_DIR.
 * Usage: npx tsx scripts/smoke-slash-commands.ts seed
 *        npx tsx scripts/smoke-slash-commands.ts http://localhost:3338 /tmp/evidence
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { planBlocksFor } from "../src/core/plan-blocks";
import { CURRENT_CHAT_VERSION, type LhMessage, type PlanTree } from "../src/core";

const id = "chat_slash_smoke";
if (process.argv[2] === "seed") {
	assert.ok(process.env.LH_DATA_DIR, "Use a fresh LH_DATA_DIR");
	const tree = { nodes: [{ id: "fractions", title: "Fractions" }, { id: "addition", title: "Adding fractions" }], edges: [{ from: "fractions", to: "addition" }], version: 1 } satisfies PlanTree;
	// Native assistant/result shape matches tests/plan-blocks.test.ts.
	const turn: LhMessage[] = [
		{ id: "m1", role: "assistant", content: [{ type: "text", text: "We will learn fractions and then add them." }, { type: "toolCall", id: "call_m1", name: "plan_init", arguments: { tree } }], api: "openai-completions", provider: "openrouter", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() },
		{ id: "r_m1", role: "toolResult", toolCallId: "call_m1", toolName: "plan_init", content: [{ type: "text", text: "ok" }], details: { ok: true, tree }, isError: false, timestamp: Date.now() },
	];
	const dir = path.join(process.env.LH_DATA_DIR, "chats"); mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, title: "Slash command smoke", version: CURRENT_CHAT_VERSION, kind: "teach", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), tree, messages: [...turn, ...planBlocksFor([], turn, tree, turn)] }));
	console.log(`Seeded ${path.join(dir, `${id}.json`)}`);
} else {
	const { default: puppeteer } = await import("puppeteer-core");
	const evidence = process.argv[3]; assert.ok(evidence, "Specify a unique evidence directory"); mkdirSync(evidence, { recursive: true });
	const browser = await puppeteer.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
	const page = await browser.newPage();
	try {
		await page.setViewport({ width: 1440, height: 1000 });
		const errors: string[] = []; page.on("pageerror", error => errors.push(String(error)));
		await page.goto(`${process.argv[2]}/chat/${id}`, { waitUntil: "domcontentloaded", timeout: 300_000 });
		const editor = '[data-testid="composer"] [role="textbox"]'; await page.waitForSelector(editor);
		await page.waitForFunction(selector => Object.keys(document.querySelector(selector) ?? {}).some(key => key.startsWith("__reactProps")), { timeout: 120_000 }, editor);
		console.log("Hydrated composer ready");
		await page.click(editor); await page.keyboard.type("/");
		await page.waitForSelector('[data-testid="slash-command-popup"] [role="option"]');
		console.log("Slash popup opened");
		const names = await page.$$eval('[role="option"]', rows => rows.map(row => row.textContent));
		assert.ok(names.some(name => name?.includes("/plan"))); assert.ok(names.some(name => name?.includes("/export")));
		await page.screenshot({ path: path.join(evidence, "commands.png") });
		await page.keyboard.type("pla"); await page.keyboard.press("Enter");
		await page.waitForSelector('[data-testid="plan-popup"]');
		assert.ok(await page.$('[data-testid="plan-node-fractions"]'));
		await page.screenshot({ path: path.join(evidence, "plan.png") });
		await page.click('[data-testid="plan-popup-close"]');
		const session = await page.createCDPSession();
		await session.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: evidence });
		await page.click(editor); await page.keyboard.type("/export");
		await page.keyboard.press("Enter");
		console.log("Export command submitted; waiting for the downloaded file");
		const { access } = await import("node:fs/promises");
		const download = path.join(evidence, "slash-command-smoke.md");
		// Browser downloads settle asynchronously; bounded wait for the actual file.
		for (let attempt = 0; attempt < 1200; attempt++) {
			try { await access(download); break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
		}
		const response = await fetch(`${process.argv[2]}/api/chats/${id}/markdown`);
		assert.equal(response.status, 200); assert.match(response.headers.get("content-disposition")!, /attachment/);
		const markdown = readFileSync(download, "utf8"); assert.match(markdown, /fractions/i);
		assert.deepEqual(errors, []);
		writeFileSync(path.join(evidence, "result.json"), JSON.stringify({ commands: names, planOpened: true, markdownDownload: download, markdownBytes: Buffer.byteLength(markdown), pageErrors: errors }, null, 2));
		console.log(JSON.stringify({ popupCommands: names.length, planOpened: true, markdownDownload: download, pageErrors: errors }));
	} catch (error) {
		await page.screenshot({ path: path.join(evidence, "failure.png") });
		writeFileSync(path.join(evidence, "failure.html"), await page.content());
		throw error;
	} finally { await browser.close(); }
}
