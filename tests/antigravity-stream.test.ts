import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { Agent } from '@earendil-works/pi-agent-core';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import type { Message, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { createAntigravityStreamFunction, formatResetTime, parseQuotaResetMs } from '../src/agent/antigravity/stream.ts';
import { antigravityPiModel } from '../src/agent/antigravity/provider.ts';
import {
	antigravityBinariesInUse,
	setAntigravityCatalog,
	type AntigravityFailoverInput,
	type AntigravityFailoverResult,
} from '../src/agent/antigravity/runtime-source.ts';
import type { AntigravityLaunchSpec, SpawnAcp } from '../src/agent/antigravity/acp-client.ts';
import { toLlmMessages, type LhMessage } from '../src/core/native-messages.ts';

const fake = fileURLToPath(new URL('./fixtures/antigravity/fake-agy.mjs', import.meta.url));
const catalogModel = { id: 'gemini-3.8-flash', name: 'Flash', thinkingLevels: ['low', 'medium', 'high'] as ('low' | 'medium' | 'high')[] };
setAntigravityCatalog({ models: [catalogModel], contextWindow: null, updatedAt: 0 });
const model = antigravityPiModel(catalogModel, null);
const hi: Message = { role: 'user', content: 'hi', timestamp: 0 };
const tools = [{ name: 'weather', description: 'Weather', parameters: { type: 'object' as const, properties: { city: { type: 'string' as const } } } }];
const ctx = (messages: Message[] = [hi]) => normalizeContext({ systemPrompt: 'Teach carefully.', messages, tools });
const result = { role: 'toolResult' as const, toolCallId: 'call-1', toolName: 'weather', content: [{ type: 'text' as const, text: 'sunny' }], isError: false, timestamp: 0 };

function setup(
	t: TestContext,
	scripts: object[][],
	onQuotaError?: (input: AntigravityFailoverInput) => AntigravityFailoverResult | null,
) {
	const dir = mkdtempSync(join(tmpdir(), 'fake-agy-test-'));
	const calls: { child: ReturnType<typeof spawn>; cwd: string; tmpdir: string; args: string[]; entries: string[]; log: string; sent: string[] }[] = [];
	t.after(() => { for (const call of calls) call.child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
	let spec: AntigravityLaunchSpec = {
		binary: join(dir, 'agy'),
		profileDir: join(dir, 'profile'),
		accountId: 'acc-1',
		tempRoot: join(dir, 'tmp'),
	};
	const spawnAcp: SpawnAcp = (_binary, args, options) => {
		const log = join(dir, `log-${calls.length}`);
		const script = scripts[Math.min(calls.length, scripts.length - 1)];
		const entries = readdirSync(options.cwd);
		const child = spawn(process.execPath, [fake, ...args], {
			cwd: options.cwd,
			env: { ...options.env, FAKE_AGY_LOG: log, FAKE_AGY_SCRIPT: JSON.stringify(script) },
			stdio: 'pipe',
		});
		const sent: string[] = [];
		const write = child.stdin.write.bind(child.stdin);
		child.stdin.write = ((chunk: any, ...rest: any[]) => { sent.push(String(chunk)); return (write as any)(chunk, ...rest); }) as typeof child.stdin.write;
		calls.push({ child, cwd: options.cwd, tmpdir: options.env.TMPDIR ?? '', args, entries, log, sent });
		return child;
	};
	return {
		dir,
		calls,
		get spec() { return spec; },
		setSpec(next: AntigravityLaunchSpec) { spec = next; },
		stream: createAntigravityStreamFunction(() => spec, spawnAcp, onQuotaError),
	};
}

async function collect(stream: ReturnType<ReturnType<typeof createAntigravityStreamFunction>>) {
	const events = [];
	for await (const event of stream) events.push(event);
	return events;
}
const logs = (path: string): any[] => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
async function cleaned(call: { child: ReturnType<typeof spawn>; cwd: string; tmpdir: string }, binary: string) {
	const until = Date.now() + 3000;
	while (existsSync(call.cwd) || (call.tmpdir && existsSync(call.tmpdir)) || antigravityBinariesInUse().has(binary)) {
		assert.ok(Date.now() < until, 'cleanup timed out');
		await sleep(10);
	}
	assert.ok(call.child.exitCode !== null || call.child.signalCode !== null);
}
const turn = (stream: ReturnType<typeof createAntigravityStreamFunction>, messages: Message[] = [hi], options: SimpleStreamOptions = {}) => collect(stream(model, ctx(messages), { sessionId: 'test', ...options }));
const done = (events: Awaited<ReturnType<typeof collect>>) => { const e = events.at(-1); assert.ok(e?.type === 'done'); return e.message; };
const permission = { type: 'permission', id: 'call-1', name: 'mcp_learnharness_weather', args: { city: 'Paris', toolSummary: 'look up' } };
const call = { type: 'call', name: 'weather', args: { city: 'Paris' } };

test('text, usage, launch isolation, model and session configuration', async t => {
	const oldGemini = process.env.GEMINI_API_KEY, oldGoogle = process.env.GOOGLE_API_KEY, oldBrowser = process.env.BROWSER;
	process.env.GEMINI_API_KEY = 'secret'; process.env.GOOGLE_API_KEY = 'secret'; process.env.BROWSER = 'firefox';
	t.after(() => {
		if (oldGemini === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = oldGemini;
		if (oldGoogle === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = oldGoogle;
		if (oldBrowser === undefined) delete process.env.BROWSER; else process.env.BROWSER = oldBrowser;
	});
	const s = setup(t, [[{ type: 'chunk', text: 'Hello' }, { type: 'usage_update', size: 12345 }, { type: 'reply', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 5, thoughtTokens: 4 } }]]);
	const events = await turn(s.stream, [hi], { reasoning: 'low' }); const message = done(events);
	assert.deepEqual(events.map(e => e.type), ['start', 'text_start', 'text_delta', 'text_end', 'done']);
	assert.deepEqual(message.content, [{ type: 'text', text: 'Hello' }]);
	assert.deepEqual([message.usage.input, message.usage.output, message.usage.cacheRead, message.usage.cacheWrite, message.usage.totalTokens, message.usage.reasoning], [100, 20, 30, 5, 155, 4]);
	assert.equal((message as any).cliContextWindow, 12345);
	await cleaned(s.calls[0]!, s.spec.binary);
	const records = logs(s.calls[0]!.log);
	const start = records[0];
	assert.deepEqual(start.argv, ['acp', '--gemini-dir', s.spec.profileDir, '--app-data-dir', 'antigravity-acp', '--include-default-customizations=false', '--disable-telemetry']);
	assert.deepEqual(s.calls[0]!.entries, []);
	assert.equal(start.env.GEMINI_HOME, s.spec.profileDir);
	assert.equal(start.env.SSH_CONNECTION, '127.0.0.1 0 127.0.0.1 0');
	assert.equal(start.env.AGY_ACP_FORCE_FILE_STORAGE, '1');
	assert.equal(start.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
	assert.ok(start.env.TMPDIR.startsWith(s.spec.tempRoot));
	assert.equal(start.env.GEMINI_API_KEY, undefined);
	assert.equal(start.env.GOOGLE_API_KEY, undefined);
	assert.equal(start.env.BROWSER, undefined);
	const get = (method: string) => records.find(r => r.message?.method === method).message.params;
	assert.deepEqual(get('initialize').clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
	assert.equal(get('session/set_model').modelId, 'gemini-3.8-flash-low');
	const session = get('session/new');
	assert.match(session._meta.antigravity.systemPrompt.append, /LearnHarness[\s\S]*Teach carefully/);
	assert.equal(session.mcpServers[0].type, 'http');
	assert.equal(session.mcpServers[0].name, 'learnharness');
	assert.match(session.mcpServers[0].url, /^http:\/\/127\.0\.0\.1:/);
	assert.match(session.mcpServers[0].headers[0].value, /^Bearer /);
});

test('unsupported reasoning falls back to medium', async t => {
	const s = setup(t, [[{ type: 'reply' }]]);
	done(await turn(s.stream, [hi], { reasoning: 'max' }));
	await cleaned(s.calls[0]!, s.spec.binary);
	assert.equal(logs(s.calls[0]!.log).find(r => r.message?.method === 'session/set_model').message.params.modelId, 'gemini-3.8-flash-medium');
});

test('text and thought transitions close each block', async t => {
	const s = setup(t, [[{ type: 'chunk', text: 'a' }, { type: 'chunk', kind: 'thought', text: 'b' }, { type: 'chunk', text: 'c' }, { type: 'reply' }]]);
	const events = await turn(s.stream);
	assert.deepEqual(events.map(e => e.type), ['start', 'text_start', 'text_delta', 'text_end', 'thinking_start', 'thinking_delta', 'thinking_end', 'text_start', 'text_delta', 'text_end', 'done']);
	assert.deepEqual(done(events).content, [{ type: 'text', text: 'a' }, { type: 'thinking', thinking: 'b' }, { type: 'text', text: 'c' }]);
	await cleaned(s.calls[0]!, s.spec.binary);
});

test('tool admission and result continue on the same process', async t => {
	const s = setup(t, [[permission, call, { type: 'reply' }]]);
	const first = done(await turn(s.stream));
	assert.equal(first.stopReason, 'toolUse');
	assert.deepEqual(first.content, [{ type: 'toolCall', id: 'call-1', name: 'weather', arguments: { city: 'Paris' } }]);
	const second = done(await turn(s.stream, [hi, first, result]));
	assert.deepEqual(second.content, [{ type: 'text', text: 'sunny' }]);
	assert.equal(s.calls.length, 1);
	await cleaned(s.calls[0]!, s.spec.binary);
	assert.equal(logs(s.calls[0]!.log).find(r => r.event === 'permission').result.outcome.optionId, 'allow');
});

test('live process reuse never crosses accounts', async t => {
	const s = setup(t, [[permission, call, { type: 'wait' }], [{ type: 'chunk', text: 'from acc-2' }, { type: 'reply' }]]);
	const first = done(await turn(s.stream));
	assert.equal(first.stopReason, 'toolUse');
	s.setSpec({
		binary: s.spec.binary,
		profileDir: join(s.dir, 'profile-2'),
		accountId: 'acc-2',
		tempRoot: join(s.dir, 'tmp-2'),
	});
	const second = done(await turn(s.stream, [hi, first, result]));
	assert.deepEqual(second.content, [{ type: 'text', text: 'from acc-2' }]);
	assert.equal(s.calls.length, 2);
	await cleaned(s.calls[0]!, s.spec.binary);
	await cleaned(s.calls[1]!, s.spec.binary);
	assert.equal(logs(s.calls[1]!.log)[0].env.GEMINI_HOME, join(s.dir, 'profile-2'));
});

for (const name of ['read_file', 'mcp_learnharness_unknown']) {
	test(`denies permission for ${name}`, async t => {
		const s = setup(t, [[{ ...permission, name }, { type: 'reply' }]]);
		done(await turn(s.stream));
		await cleaned(s.calls[0]!, s.spec.binary);
		assert.equal(logs(s.calls[0]!.log).find(r => r.event === 'permission').result.outcome.optionId, 'deny');
	});
}

test('mismatched MCP arguments produce compatibility error', async t => {
	const s = setup(t, [[permission, { ...call, args: { city: 'Rome' } }, { type: 'wait' }]]);
	const events = await turn(s.stream);
	const e = events.at(-1);
	assert.ok(e?.type === 'error');
	assert.match(e.error.errorMessage ?? '', /Antigravity compatibility error/);
	await cleaned(s.calls[0]!, s.spec.binary);
});

test('abort cancels, kills and cleans up', async t => {
	const s = setup(t, [[{ type: 'chunk', text: 'ready' }, { type: 'wait' }]]);
	const controller = new AbortController();
	const events = [];
	for await (const event of s.stream(model, ctx(), { signal: controller.signal })) {
		events.push(event);
		if (event.type === 'text_delta') controller.abort();
	}
	const e = events.at(-1);
	assert.ok(e?.type === 'error');
	assert.equal(e.reason, 'aborted');
	await cleaned(s.calls[0]!, s.spec.binary);
	assert.ok(s.calls[0]!.sent.some(line => JSON.parse(line).method === 'session/cancel'));
});

test('unavailable runtime reports error', async () => {
	const events = await collect(createAntigravityStreamFunction(() => null)(model, ctx()));
	const e = events.at(-1);
	assert.ok(e?.type === 'error');
	assert.match(e.error.errorMessage ?? '', /Antigravity is unavailable/);
});

test('unexpected exit reports error and cleans up', async t => {
	const s = setup(t, [[{ type: 'exit' }]]);
	const e = (await turn(s.stream)).at(-1);
	assert.ok(e?.type === 'error');
	assert.match(e.error.errorMessage ?? '', /Antigravity stopped/);
	await cleaned(s.calls[0]!, s.spec.binary);
});

test('mismatched continuation kills old process and replays in a fresh one', async t => {
	const s = setup(t, [[permission, call, { type: 'wait' }], [{ type: 'chunk', text: 'fresh' }, { type: 'reply' }]]);
	const first = done(await turn(s.stream));
	const mismatch = { ...result, toolName: 'different' };
	const second = done(await turn(s.stream, [hi, first, mismatch]));
	assert.equal(second.content[0]?.type, 'text');
	assert.equal(s.calls.length, 2);
	await cleaned(s.calls[0]!, s.spec.binary).catch(async () => {
		await cleaned(s.calls[1]!, s.spec.binary);
		await cleaned(s.calls[0]!, s.spec.binary);
	});
	await cleaned(s.calls[1]!, s.spec.binary);
	const prompt = logs(s.calls[1]!.log).find(r => r.message?.method === 'session/prompt').message.params.prompt;
	assert.match(JSON.stringify(prompt), /sunny/);
});

test('tool batch without session ID releases its process', async t => {
	const s = setup(t, [[permission, call, { type: 'wait' }]]);
	const message = done(await turn(s.stream, [hi], { sessionId: undefined }));
	assert.equal(message.stopReason, 'toolUse');
	await cleaned(s.calls[0]!, s.spec.binary);
});

test('context usage comes from usage_update.used on tool and final messages', async t => {
	const s = setup(t, [[{ type: 'usage_update', size: 131072, used: 900 }, permission, call, { type: 'usage_update', size: 131072, used: 1500 }, { type: 'reply', usage: { inputTokens: 2000, outputTokens: 120, cachedReadTokens: 400, thoughtTokens: 7 } }]]);
	const first = done(await turn(s.stream));
	assert.equal(first.stopReason, 'toolUse');
	assert.deepEqual([first.usage.input, first.usage.output, first.usage.cacheRead, first.usage.totalTokens], [900, 0, 0, 900]);
	assert.equal((first as any).cliContextWindow, 131072);
	const second = done(await turn(s.stream, [hi, first, result]));
	assert.deepEqual([second.usage.input, second.usage.output, second.usage.cacheRead, second.usage.cacheWrite, second.usage.totalTokens, second.usage.reasoning], [1380, 120, 0, 0, 1500, 7]);
	await cleaned(s.calls[0]!, s.spec.binary);
});

test('a held call agy abandons ends the session so the result replays fresh', async t => {
	const s = setup(t, [[permission, { ...call, timeoutMs: 200 }, { type: 'chunk', text: 'gave up' }, { type: 'reply' }], [{ type: 'chunk', text: 'fresh' }, { type: 'reply' }]]);
	const first = done(await turn(s.stream));
	assert.equal(first.stopReason, 'toolUse');
	await cleaned(s.calls[0]!, s.spec.binary);
	const second = done(await turn(s.stream, [hi, first, result]));
	assert.deepEqual(second.content, [{ type: 'text', text: 'fresh' }]);
	assert.equal(s.calls.length, 2);
	assert.match(JSON.stringify(logs(s.calls[1]!.log).find(r => r.message?.method === 'session/prompt').message.params.prompt), /sunny/);
	await cleaned(s.calls[1]!, s.spec.binary);
});

test('missing model in active catalog fails with account name', async t => {
	const otherModel = antigravityPiModel({ id: 'nonexistent-model', name: 'Missing', thinkingLevels: [] }, null);
	const s = setup(t, []);
	const events = await collect(s.stream(otherModel, ctx(), { sessionId: 'test' }));
	const e = events.at(-1);
	assert.ok(e?.type === 'error');
	assert.equal(e.error.errorMessage, "Model nonexistent-model isn't available on Antigravity account acc-1.");
});

test('quota duration parser handles real agy strings and defaults to 1h', () => {
	assert.equal(parseQuotaResetMs('Resets in 1h26m40s.'), ((1 * 60 + 26) * 60 + 40) * 1000);
	assert.equal(parseQuotaResetMs('Error 429, Message: Individual quota reached. Resets in 108h38m49s., Status: RESOURCE_EXHAUSTED'), ((108 * 60 + 38) * 60 + 49) * 1000);
	assert.equal(parseQuotaResetMs('Resets in 45s'), 45_000);
	assert.equal(parseQuotaResetMs('Individual quota reached'), 60 * 60_000);
});

test('quota failover switches account, reruns fresh, sets lhNotice, and skips emitted output', async t => {
	let failoverCalls = 0;
	const s = setup(t, [
		[{ type: 'quota', message: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h26m40s.' }],
		[{ type: 'quota', message: 'Error 429, Message: Individual quota reached. Resets in 2h0m0s., Status: RESOURCE_EXHAUSTED' }],
		[{ type: 'chunk', text: 'Success from C' }, { type: 'reply' }],
	], (input) => {
		failoverCalls++;
		if (input.accountId === 'acc-1') {
			return {
				previousAccountName: 'Paid',
				previousPausedUntil: input.pausedUntil,
				switched: {
					spec: { binary: s.spec.binary, profileDir: join(s.dir, 'profile-b'), accountId: 'acc-2', tempRoot: join(s.dir, 'tmp-b') },
					accountName: 'Student',
					catalog: { models: [catalogModel], contextWindow: null, updatedAt: 1 },
				},
			};
		}
		return {
			previousAccountName: 'Student',
			previousPausedUntil: input.pausedUntil,
			switched: {
				spec: { binary: s.spec.binary, profileDir: join(s.dir, 'profile-c'), accountId: 'acc-3', tempRoot: join(s.dir, 'tmp-c') },
				accountName: 'Backup',
				catalog: { models: [catalogModel], contextWindow: null, updatedAt: 1 },
			},
		};
	});

	const events = await turn(s.stream);
	const message = done(events) as LhMessage;
	assert.equal(failoverCalls, 2);
	assert.equal(s.calls.length, 3);
	assert.deepEqual((message as any).content, [{ type: 'text', text: 'Success from C' }]);
	assert.match(message.lhNotice ?? '', /^Antigravity account "Paid" reached its quota \(resets \d\d:\d\d\)\. Switched to "Student"\. Antigravity account "Student" reached its quota \(resets \d\d:\d\d\)\. Switched to "Backup"\.$/);
	await cleaned(s.calls[0]!, s.spec.binary);
	await cleaned(s.calls[1]!, s.spec.binary);
	await cleaned(s.calls[2]!, s.spec.binary);

	// Verify lhNotice is stripped before model input by toLlmMessages, and carried through Agent + persistTurn
	const llmMessages = toLlmMessages([message]);
	assert.equal((llmMessages[0] as any).lhNotice, undefined);
});

test('quota error AFTER output started does NOT fail over', async t => {
	let failoverCalled = false;
	const s = setup(t, [
		[{ type: 'chunk', text: 'Partial' }, { type: 'quota' }],
	], () => { failoverCalled = true; return null; });
	const events = await turn(s.stream);
	const e = events.at(-1);
	assert.ok(e?.type === 'error');
	assert.equal(failoverCalled, false);
	await cleaned(s.calls[0]!, s.spec.binary);
});

test('quota error in ACP data field triggers failover', async t => {
	let failoverCalled = false;
	const s = setup(t, [
		[{ type: 'error', code: -32603, message: 'Request failed', data: { status: 'RESOURCE_EXHAUSTED', detail: 'Resets in 10m0s' } }],
		[{ type: 'chunk', text: 'Recovered' }, { type: 'reply' }],
	], (input) => {
		failoverCalled = true;
		return {
			previousAccountName: 'Paid',
			previousPausedUntil: input.pausedUntil,
			switched: {
				spec: { binary: s.spec.binary, profileDir: join(s.dir, 'profile-b'), accountId: 'acc-2', tempRoot: join(s.dir, 'tmp-b') },
				accountName: 'Backup',
				catalog: { models: [catalogModel], contextWindow: null, updatedAt: 1 },
			},
		};
	});
	const message = done(await turn(s.stream)) as LhMessage;
	assert.equal(failoverCalled, true);
	assert.match(message.lhNotice ?? '', /Switched to "Backup"\./);
	await cleaned(s.calls[0]!, s.spec.binary);
	await cleaned(s.calls[1]!, s.spec.binary);
});

test('all accounts exhausted emits exact quota summary error', async t => {
	const s = setup(t, [[{ type: 'quota' }]], (input) => ({
		previousAccountName: 'Paid',
		previousPausedUntil: input.pausedUntil,
		switched: null,
		exhaustedMessage: `Every Antigravity account is out of quota. Paid resets ${formatResetTime(input.pausedUntil)}; Student resets 18:00.`,
	}));
	const events = await turn(s.stream);
	const e = events.at(-1);
	assert.ok(e?.type === 'error');
	assert.match(e.error.errorMessage ?? '', /^Every Antigravity account is out of quota\. Paid resets \d\d:\d\d; Student resets 18:00\.$/);
	await cleaned(s.calls[0]!, s.spec.binary);
});

test('lhNotice survives pi-agent-core Agent -> runPiTurn -> persistTurn -> SessionModel.nativeMessages', async t => {
	const dataDir = mkdtempSync(join(tmpdir(), 'lh-notice-flow-'));
	process.env.LH_DATA_DIR = dataDir;
	t.after(() => rmSync(dataDir, { recursive: true, force: true }));

	const { stores } = await import('../src/server/stores.ts');
	const { runPiTurn, piTurnResponse } = await import('../src/server/pi/ui-stream.ts');
	const { persistTurn } = await import('../src/server/turn-service.ts');
	const { SessionModel } = await import('../components/session-core.ts');

	const chat = stores.chatStore.createChat('Notice test');
	const userMsg: LhMessage = { id: 'u1', role: 'user', content: 'hi', timestamp: 1 };
	stores.chatStore.saveMessages(chat.id, [userMsg]);

	const s = setup(t, [
		[{ type: 'quota' }],
		[{ type: 'chunk', text: 'Hello after switch' }, { type: 'reply' }],
	], (input) => ({
		previousAccountName: 'A',
		previousPausedUntil: input.pausedUntil,
		switched: {
			spec: { binary: s.spec.binary, profileDir: join(s.dir, 'profile-b'), accountId: 'acc-2', tempRoot: join(s.dir, 'tmp-b') },
			accountName: 'B',
			catalog: { models: [catalogModel], contextWindow: null, updatedAt: 1 },
		},
	}));

	const agent = new Agent({
		initialState: { systemPrompt: 'Teach.', model, tools: [], messages: [userMsg] as any },
		streamFn: s.stream,
		convertToLlm: toLlmMessages,
	});

	let persisted: LhMessage[] = [];
	const handle = runPiTurn({
		agent,
		onFinish: (messages, isAborted) => {
			persisted = persistTurn(stores.chatStore, chat.id, 1, messages, isAborted);
		},
	});
	const sseText = await piTurnResponse(handle).text();
	assert.match(sseText, /lhNotice/);

	assert.equal(persisted.length, 1);
	assert.match(persisted[0]!.lhNotice ?? '', /Antigravity account "A" reached its quota/);
	const saved = stores.chatStore.getChat(chat.id)!;
	assert.equal(saved.messages.at(-1)?.lhNotice, persisted[0]!.lhNotice);

	const session = new SessionModel({ chatId: chat.id, initialMessages: saved.messages });
	assert.equal(session.getState().nativeMessages.at(-1)?.lhNotice, persisted[0]!.lhNotice);

	await cleaned(s.calls[0]!, s.spec.binary);
	await cleaned(s.calls[1]!, s.spec.binary);
});
