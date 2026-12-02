import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractionCall } from '../src/agent/subagents/extraction-call.ts';
import { parseGraphSettingsBody } from '../src/server/settings-body.ts';
import { resolveSettings } from '../src/core/settings-resolution.ts';

test('hung providers terminate even when they ignore abort', async () => {
	let signal: AbortSignal | undefined;
	await assert.rejects(extractionCall((s) => { signal = s; return new Promise(() => {}); }, undefined, 10, 1), /timed out/);
	assert.equal(signal?.aborted, true);
});
test('transient failure retries without repeating successful calls', async () => {
	let calls = 0;
	assert.equal(await extractionCall(async () => { if (++calls === 1) throw new Error('503'); return 42; }, undefined, 100, 2), 42);
	assert.equal(calls, 2);
});
test('permanent failure and user cancellation do not retry', async () => {
	let calls = 0;
	await assert.rejects(extractionCall(async () => { calls++; throw new Error('background use disabled'); }), /background/);
	assert.equal(calls, 1);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(extractionCall(async () => { calls++; }, controller.signal));
	assert.equal(calls, 1);
});
test('auto extraction defaults on for existing installs and preserves an explicit opt out', () => {
	assert.equal(resolveSettings(null).graph.autoExtract, true);
	assert.equal(resolveSettings({ version: 1, graph: {} }).graph.autoExtract, true);
	const parsed = parseGraphSettingsBody({ autoExtract: false });
	assert.equal(parsed.ok, true);
	if (parsed.ok) assert.equal(resolveSettings({ version: 1, graph: parsed.settings }).graph.autoExtract, false);
	assert.equal(parseGraphSettingsBody({ autoExtract: 'yes' }).ok, false);
});
test('structured rate limits retry while exhausted quotas stop immediately', async () => {
 let calls = 0;
 assert.equal(await extractionCall(async () => { if (++calls === 1) throw Object.assign(new Error('busy'), {status: 429}); return 'ok'; }, undefined, 100, 2), 'ok');
 calls = 0;
 await assert.rejects(extractionCall(async () => { calls++; throw new Error('429 insufficient_quota'); }), /quota/);
 assert.equal(calls, 1);
});
