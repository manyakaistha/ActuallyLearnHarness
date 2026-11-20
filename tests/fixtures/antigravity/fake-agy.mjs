import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const logPath = process.env.FAKE_AGY_LOG;
const log = (entry) => { if (logPath) appendFileSync(logPath, JSON.stringify(entry) + '\n'); };
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
log({ event: 'start', argv: process.argv.slice(2), cwd: process.cwd(), env: { ...process.env } });

if (process.argv.includes('--login')) {
	const mode = process.env.FAKE_AGY_LOGIN_MODE || 'normal';
	if (mode === 'no-output') {
		process.stdin.resume();
	} else {
		process.stdout.write('Open this link in a browser to log in with Google:\n');
		if (mode === 'no-link') {
			process.stdin.resume();
		} else if (mode === 'bad-url') {
			process.stdout.write('  https://accounts.google.com/o/oauth2/auth?redirect_uri=https://evil.invalid\n');
			process.stdin.resume();
		} else {
			const authUrl = process.env.FAKE_AGY_AUTH_URL
				|| 'https://accounts.google.com/o/oauth2/auth?client_id=fake&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=fake-state-123';
			process.stdout.write(`  ${authUrl}\n`);
			process.stdout.write('Then paste the authorization code, or the full URL of the page you land on, and press Enter:\n');
			let gotLine = false;
			const rl = createInterface({ input: process.stdin });
			rl.once('line', (line) => {
				gotLine = true;
				rl.close();
				const code = line.trim();
				if (!code || code === 'bad-code' || process.env.FAKE_AGY_LOGIN_FAIL === '1') {
					process.exit(1);
				}
				const acpDir = join(process.env.GEMINI_HOME, 'antigravity-acp');
				mkdirSync(acpDir, { recursive: true, mode: 0o700 });
				writeFileSync(
					join(acpDir, 'antigravity-oauth-token'),
					JSON.stringify({
						auth_method: 'oauth-personal',
						id_token_email: process.env.FAKE_AGY_EMAIL || 'user@example.com',
						token: { access_token: 'fake-access-token', refresh_token: 'fake-refresh-token', expiry: '2099-01-01T00:00:00Z' },
					}),
					{ mode: 0o600 },
				);
				process.exit(0);
			});
			rl.once('close', () => {
				if (!gotLine) {
					process.stdout.write('login cancelled: no authorization code was entered\n');
					process.exit(1);
				}
			});
		}
	}
} else {
	const scriptValue = process.env.FAKE_AGY_SCRIPT || '[]';
	const steps = JSON.parse(scriptValue.startsWith('[') ? scriptValue : readFileSync(scriptValue, 'utf8'));
	let server, nextId = 1000;
	const pending = new Map();
	function request(method, params) { const id = nextId++; send({ jsonrpc: '2.0', id, method, params }); return new Promise(resolve => pending.set(id, resolve)); }
	function update(update) { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update } }); }
	async function run(id) {
		let client;
		for (const step of steps) {
			if (step.type === 'chunk') update({ sessionUpdate: step.kind === 'thought' ? 'agent_thought_chunk' : 'agent_message_chunk', content: { type: 'text', text: step.text } });
			if (step.type === 'usage_update') update({ sessionUpdate: 'usage_update', size: step.size, ...(step.used === undefined ? {} : { used: step.used }) });
			if (step.type === 'permission') { const result = await request('session/request_permission', { sessionId: 'fake-session', toolCall: { toolCallId: step.id, name: step.name, rawInput: step.args }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] }); log({ event: 'permission', result }); }
			if (step.type === 'call') {
				if (!client) { client = new Client({ name: 'fake-agy', version: '1.0.0' }); const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: Object.fromEntries(server.headers.map(h => [h.name, h.value])) } }); await client.connect(transport); await client.listTools(); }
				try { const result = await client.callTool({ name: step.name, arguments: step.args, _meta: { progressToken: 'fake-progress' } }, undefined, step.timeoutMs ? { timeout: step.timeoutMs } : undefined); log({ event: 'tool-result', result }); update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: result.content.map(c => c.text || '').join('') } }); } catch (error) { log({ event: 'tool-error', message: String(error) }); }
			}
			if (step.type === 'quota') {
				send({
					jsonrpc: '2.0',
					id,
					error: {
						code: step.code ?? -32603,
						message: step.message ?? 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h26m40s.',
						...(step.data !== undefined ? { data: step.data } : {}),
					},
				});
				return;
			}
			if (step.type === 'error') {
				send({
					jsonrpc: '2.0',
					id,
					error: {
						code: step.code ?? -32603,
						message: step.message,
						...(step.data !== undefined ? { data: step.data } : {}),
					},
				});
				return;
			}
			if (step.type === 'exit') process.exit(17);
			if (step.type === 'wait') return;
			if (step.type === 'reply') send({ jsonrpc: '2.0', id, result: { stopReason: step.stopReason || 'end_turn', usage: step.usage } });
		}
	}
	createInterface({ input: process.stdin }).on('line', line => {
		const msg = JSON.parse(line); log({ event: 'received', message: msg });
		if (!msg.method) { const resolve = pending.get(msg.id); if (resolve) { pending.delete(msg.id); resolve(msg.result); } return; }
		if (msg.method === 'initialize') {
			send({
				jsonrpc: '2.0',
				id: msg.id,
				result: process.env.FAKE_AGY_NO_LOGOUT === '1'
					? { protocolVersion: 1 }
					: { protocolVersion: 1, agentCapabilities: { auth: { logout: true } } },
			});
		} else if (msg.method === 'authenticate') {
			if (process.env.FAKE_AGY_REQUIRE_TOKEN === '1') {
				try {
					readFileSync(join(process.env.GEMINI_HOME, 'antigravity-acp', 'antigravity-oauth-token'), 'utf8');
				} catch {
					send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'No browser is available here' } });
					return;
				}
			}
			send({ jsonrpc: '2.0', id: msg.id, result: { _meta: { antigravity: { tier: { name: process.env.FAKE_AGY_TIER || 'Google AI Pro' } } } } });
		} else if (msg.method === 'logout') {
			rmSync(join(process.env.GEMINI_HOME, 'antigravity-acp', 'antigravity-oauth-token'), { force: true });
			send({ jsonrpc: '2.0', id: msg.id, result: {} });
		} else if (msg.method === 'session/new') {
			server = msg.params.mcpServers[0];
			const availableModels = process.env.FAKE_AGY_MODELS
				? JSON.parse(process.env.FAKE_AGY_MODELS)
				: [{ modelId: 'gemini-3.8-flash-low' }];
			const configOptions = process.env.FAKE_AGY_CONFIG_OPTIONS
				? JSON.parse(process.env.FAKE_AGY_CONFIG_OPTIONS)
				: [];
			send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fake-session', models: { availableModels }, configOptions } });
		} else if (msg.method === 'session/set_model') {
			const windows = process.env.FAKE_AGY_CONTEXT_WINDOWS ? JSON.parse(process.env.FAKE_AGY_CONTEXT_WINDOWS) : null;
			if (windows && windows[msg.params.modelId]) {
				update({ sessionUpdate: 'usage_update', size: windows[msg.params.modelId] });
			}
			send({ jsonrpc: '2.0', id: msg.id, result: {} });
		} else if (msg.method === 'session/close') {
			send({ jsonrpc: '2.0', id: msg.id, result: {} });
		} else if (msg.method === 'session/prompt') {
			void run(msg.id).catch(error => { log({ event: 'script-error', message: String(error) }); process.exit(1); });
		} else if (msg.method === 'test/error') send({ jsonrpc: '2.0', id: msg.id, error: { code: 42, message: 'test error', data: { detail: true } } });
		else if (msg.method === 'test/raw') { process.stdout.write('raw output\n'); send({ jsonrpc: '2.0', id: msg.id, result: 'ok' }); }
		else if (msg.method === 'test/unknown') { void request('unsupported/method', {}).then(result => log({ event: 'unknown-result', result })); send({ jsonrpc: '2.0', id: msg.id, result: 'ok' }); }
	});
}
