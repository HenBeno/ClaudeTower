import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { loadConfig, type CollectorConfig } from './config';
import { createServer } from './http';
import { replaySpool } from './spool';
import { Store } from './store';

const HOOK = path.resolve(__dirname, '../../hook/dist/agent-tower-hook.js');
const PORT = 47900 + Math.floor(Math.random() * 90);
const HOOK_BUDGET_MS = 150;

let home: string;
let config: CollectorConfig;
let store: Store;
let server: http.Server;

const env = (): NodeJS.ProcessEnv => ({ ...process.env, AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT) });

function runHook(payload: unknown, raw = false) {
  const started = process.hrtime.bigint();
  const res = spawnSync(process.execPath, [HOOK], { input: raw ? String(payload) : JSON.stringify(payload), env: env(), encoding: 'utf8' });
  return { ...res, ms: Number(process.hrtime.bigint() - started) / 1e6 };
}

function request(method: string, url: string, opts: { token?: string; host?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts.token) headers['x-agent-tower-token'] = opts.token;
    if (opts.host) headers.host = opts.host;
    const req = http.request({ host: '127.0.0.1', port: PORT, path: url, method, headers }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Async variant: spawnSync would block this process's event loop and starve the in-process server. */
function runHookAsync(payload: unknown): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], { env: env(), stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('close', (code) => resolve(code ?? -1));
    child.stdin.end(JSON.stringify(payload));
  });
}

const prompt = { session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: '/Users/me/shop', prompt: 'Add login' };

before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-e2e-'));
  config = loadConfig({ AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT), AGENT_TOWER_WEB_DIR: home } as NodeJS.ProcessEnv);
  store = new Store(config.stateFile);
});

after(() => {
  server?.closeAllConnections();
  server?.close();
  store.flush();
  fs.rmSync(home, { recursive: true, force: true });
});

test('token file has mode 600', () => {
  const file = path.join(home, 'token');
  if (process.platform === 'win32') assert.equal(fs.existsSync(file), true);
  else assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('hook with collector DOWN: exit 0, silent, fast, spools every event', () => {
  fs.rmSync(path.join(home, 'spool.jsonl'), { force: true });
  runHook(prompt); // first event of a session also resolves and caches the claude pid
  const runs = Array.from({ length: 5 }, () => runHook(prompt));
  for (const res of runs) {
    assert.equal(res.status, 0);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
  }
  const best = Math.min(...runs.map((r) => r.ms)); // min of N: robust to scheduler noise
  assert.ok(best < HOOK_BUDGET_MS, `hook took ${best.toFixed(0)}ms (budget ${HOOK_BUDGET_MS}ms)`);
  const lines = fs.readFileSync(path.join(home, 'spool.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 6);
  runHook({ ...prompt, session_id: 's2' });
});

test('hook never fails on garbage, empty input, or missing token', () => {
  for (const input of ['', 'not json', '{"a":1}', '[]', 'null']) {
    const res = runHook(input, true);
    assert.equal(res.status, 0);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
  }
});

test('collector replays the spool on start', () => {
  assert.equal(replaySpool(config.spoolFile, store), 7);
  assert.equal(Object.keys(store.snapshot.sessions).sort().join(), 's1,s2');
  assert.equal(fs.existsSync(config.spoolFile), false);
});

test('collector binds to 127.0.0.1 and rejects missing/wrong token and foreign Host', async () => {
  server = createServer(config, store);
  await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  assert.equal((server.address() as { address: string }).address, '127.0.0.1');
  assert.equal((await request('GET', '/health')).status, 200);
  const nonce = 'ab'.repeat(16);
  const health = JSON.parse((await request('GET', `/health?nonce=${nonce}`)).body) as { ok: boolean; proof?: string };
  const expected = crypto.createHmac('sha256', config.token).update(nonce).digest('hex');
  assert.equal(health.ok, true);
  assert.equal(health.proof, expected);
  assert.equal((await request('GET', '/sessions')).status, 401);
  assert.equal((await request('GET', '/sessions', { token: 'wrong' })).status, 401);
  assert.equal((await request('GET', '/health', { host: 'evil.example.com' })).status, 403);
});

test('hook -> collector end to end; payload is sanitized', async () => {
  const code = await runHookAsync({
    session_id: 's3', hook_event_name: 'PostToolUse', cwd: '/Users/me/shop', tool_name: 'Write',
    tool_input: { file_path: '/a/b.ts', content: 'TOP-SECRET-CONTENT' }, tool_response: { body: 'TOP-SECRET-RESPONSE' },
    last_assistant_message: 'TOP-SECRET-MESSAGE',
  });
  assert.equal(code, 0);
  const list = JSON.parse((await request('GET', '/sessions', { token: config.token })).body) as { sessions: { id: string }[] };
  assert.ok(list.sessions.some((s) => s.id === 's3'));
  store.flush();
  const persisted = fs.readFileSync(config.stateFile, 'utf8');
  assert.ok(!persisted.includes('TOP-SECRET'), 'no content/response/message in state.json');
});

test('update_plan items reach the board as real task counts, without extra fields', async () => {
  const code = await runHookAsync({
    session_id: 's-plan', hook_event_name: 'PreToolUse', cwd: '/Users/me/shop',
    tool_name: 'mcp__ccd_turn__update_plan',
    tool_input: {
      intro: 'TOP-SECRET-INTRO',
      items: [
        { content: 'one', status: 'completed', secret: 'TOP-SECRET-ITEM' },
        { content: 'two', status: 'pending' },
        { content: 'three', status: 'pending' },
      ],
    },
  });
  assert.equal(code, 0);
  const list = JSON.parse((await request('GET', '/sessions', { token: config.token })).body) as {
    sessions: { id: string; progress?: { done: number; total: number } }[];
  };
  const plan = list.sessions.find((s) => s.id === 's-plan');
  assert.deepEqual(plan?.progress, { done: 1, total: 3 });
  store.flush();
  const persisted = fs.readFileSync(config.stateFile, 'utf8');
  assert.ok(!persisted.includes('TOP-SECRET'), 'plan intro and extra item fields stay out of state.json');
});

test('a hidden session can be brought back (unhide), unknown ids give 404', async () => {
  assert.equal((await request('POST', '/sessions/s1/hide', { token: config.token })).status, 200);
  assert.equal(store.snapshot.sessions.s1?.hidden, true);
  assert.equal((await request('POST', '/sessions/s1/unhide', { token: config.token })).status, 200);
  assert.equal(store.snapshot.sessions.s1?.hidden, false);
  assert.equal((await request('POST', '/sessions/nope/unhide', { token: config.token })).status, 404);
});

test('invalid events are rejected; hide works and returns 404 for unknown ids', async () => {
  const bad = await new Promise<number>((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/events', method: 'POST', headers: { 'x-agent-tower-token': config.token } }, (r) => { r.resume(); resolve(r.statusCode ?? 0); });
    req.end('{"payload":{}}');
  });
  assert.equal(bad, 400);
  assert.equal((await request('POST', '/sessions/s1/hide', { token: config.token })).status, 200);
  assert.equal(store.snapshot.sessions.s1?.hidden, true);
  assert.equal((await request('POST', '/sessions/nope/hide', { token: config.token })).status, 404);
});
