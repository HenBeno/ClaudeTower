import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrokerClient, runSession, type CanUseTool, type Sdk } from '@agent-tower/runner';
import { loadConfig, type CollectorConfig } from './config';
import { createServer, defaultDeps } from './http';
import type { RunSpawner } from './runs';
import { Store } from './store';

const PORT = 47700 + Math.floor(Math.random() * 90);
let home: string;
let config: CollectorConfig;
let server: http.Server;
let exitRun: ((code: number | null) => void) | undefined;

const spawner: RunSpawner = { start: (_run, onExit) => { exitRun = onExit; return { stop: () => undefined }; } };

function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: url, method, headers: { 'x-agent-tower-token': config.token, 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (c: Buffer) => (data += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: data ? JSON.parse(data) : undefined }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function pendingBy(summaryPart: string): Promise<any> {
  for (let i = 0; i < 60; i++) {
    const found = (await call('GET', '/requests')).json.requests.find((r: any) => r.status === 'pending' && r.summary.includes(summaryPart));
    if (found) return found;
    await sleep(25);
  }
  throw new Error(`no pending request containing "${summaryPart}"`);
}

/** A fake Agent SDK: emits an init message, runs `script` (which calls canUseTool), then a result. */
function fakeSdk(sessionId: string, script: (canUseTool: CanUseTool) => Promise<void>): Sdk {
  return {
    async *query({ options }) {
      yield { type: 'system', subtype: 'init', session_id: sessionId };
      await script(options.canUseTool);
      yield { type: 'result', subtype: 'success', session_id: sessionId };
    },
  };
}

const client = () => new BrokerClient(PORT, config.token);
const QUESTIONS = [{ question: 'Which database?', header: 'DB', options: [{ label: 'Postgres' }, { label: 'SQLite' }], multiSelect: false }];

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-p3-'));
  config = { ...loadConfig({ AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT), AGENT_TOWER_WEB_DIR: home } as NodeJS.ProcessEnv), spawner };
  server = createServer(config, new Store(config.stateFile), defaultDeps(config));
  await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('two sessions, three requests: allow, deny and an answer each affect only their own request', async () => {
  const results: Record<string, unknown> = {};
  const runA = runSession(
    fakeSdk('sess-A', async (can) => {
      const first = can('Bash', { command: 'npm test' }, { signal: new AbortController().signal });
      const second = can('Bash', { command: 'rm -rf build' }, { signal: new AbortController().signal });
      [results.A1, results.A2] = await Promise.all([first, second]);
    }),
    client(), { runId: 'rA', cwd: '/x', prompt: 'a' }, new AbortController(),
  );
  const runB = runSession(
    fakeSdk('sess-B', async (can) => {
      results.B = await can('AskUserQuestion', { questions: QUESTIONS }, { signal: new AbortController().signal });
    }),
    client(), { runId: 'rB', cwd: '/x', prompt: 'b' }, new AbortController(),
  );

  const a1 = await pendingBy('npm test');
  const a2 = await pendingBy('Running: rm');
  const b = await pendingBy('asks a question');
  assert.equal(a1.sessionId, 'sess-A');
  assert.equal(b.sessionId, 'sess-B');
  assert.equal(b.kind, 'question');

  assert.equal((await call('POST', `/requests/${a1.id}/decision`, { behavior: 'allow' })).status, 200);
  assert.equal((await call('POST', `/requests/${a2.id}/decision`, { behavior: 'deny', message: 'too risky' })).status, 200);
  assert.equal((await call('POST', `/requests/${b.id}/decision`, { behavior: 'answer', answers: { 'Which database?': 'SQLite' } })).status, 200);
  assert.deepEqual(await Promise.all([runA, runB]), ['finished', 'finished']);

  assert.deepEqual(results.A1, { behavior: 'allow', updatedInput: { command: 'npm test' } });
  assert.deepEqual(results.A2, { behavior: 'deny', message: 'too risky' });
  assert.deepEqual(results.B, { behavior: 'allow', updatedInput: { questions: QUESTIONS, answers: { 'Which database?': 'SQLite' } } });
});

test('double click: exactly one decision wins, the other gets 409 already_handled', async () => {
  const run = runSession(
    fakeSdk('sess-D', async (can) => void (await can('Bash', { command: 'ls' }, { signal: new AbortController().signal }))),
    client(), { runId: 'rD', cwd: '/x', prompt: 'd' }, new AbortController(),
  );
  const req = await pendingBy('Running: ls');
  const both = await Promise.all([
    call('POST', `/requests/${req.id}/decision`, { behavior: 'allow' }),
    call('POST', `/requests/${req.id}/decision`, { behavior: 'allow' }),
  ]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(both.find((r) => r.status === 409)?.json.error, 'already_handled');
  await run;

  const late = await call('POST', `/requests/${req.id}/decision`, { behavior: 'deny' });
  assert.equal(late.status, 409);
  assert.equal(late.json.status, 'allowed', 'the old request keeps its real outcome');
});

test('stale request: when the session is stopped the request is cancelled and can no longer be decided', async () => {
  const abort = new AbortController();
  let result: unknown;
  const run = runSession(
    fakeSdk('sess-S', async (can) => { result = await can('Write', { file_path: '/x/a.ts', content: 'SECRET' }, { signal: abort.signal }); }),
    client(), { runId: 'rS', cwd: '/x', prompt: 's' }, abort,
  );
  const req = await pendingBy('Writing a.ts');
  // File text appears only in the capped, in-memory diff preview, never in the summary or detail.
  assert.ok(!JSON.stringify({ ...req, diff: undefined }).includes('SECRET'), 'file contents stay out of summary and detail');
  assert.deepEqual(req.diff?.lines, [{ op: 'add', text: 'SECRET' }]);
  abort.abort();
  await run;
  assert.deepEqual(result, { behavior: 'deny', message: 'The session was stopped' });
  const late = await call('POST', `/requests/${req.id}/decision`, { behavior: 'allow' });
  assert.equal(late.status, 409);
  assert.equal(late.json.status, 'cancelled');
});

test('decisions are validated: wrong kind, unknown question, missing answers, unknown id', async () => {
  const q = (await call('POST', '/requests', { sessionId: 's', toolName: 'AskUserQuestion', summary: 'Claude asks a question', questions: QUESTIONS })).json.id;
  const p = (await call('POST', '/requests', { sessionId: 's', toolName: 'Bash', summary: 'Bash: x' })).json.id;
  assert.equal((await call('POST', `/requests/${q}/decision`, { behavior: 'allow' })).status, 400);
  assert.equal((await call('POST', `/requests/${q}/decision`, { behavior: 'answer', answers: { 'Other?': 'x' } })).status, 400);
  assert.equal((await call('POST', `/requests/${q}/decision`, { behavior: 'answer', answers: {} })).status, 400);
  assert.equal((await call('POST', `/requests/${p}/decision`, { behavior: 'answer', answers: { a: 'b' } })).status, 400);
  assert.equal((await call('POST', `/requests/${p}/decision`, { behavior: 'maybe' })).status, 400);
  assert.equal((await call('POST', '/requests/nope/decision', { behavior: 'allow' })).status, 404);
  assert.equal((await call('POST', `/requests/${q}/decision`, { behavior: 'deny' })).status, 200, 'a question can be declined');
});

test('fail closed: with no collector, the runner denies instead of approving', async () => {
  let result: unknown;
  const dead = new BrokerClient(1, 'tok');
  await runSession(
    fakeSdk('sess-X', async (can) => { result = await can('Bash', { command: 'rm -rf /' }, { signal: new AbortController().signal }); }),
    dead, { runId: 'rX', cwd: '/x', prompt: 'x' }, new AbortController(),
  );
  assert.equal((result as { behavior: string }).behavior, 'deny');
});

test('POST /runs validates input; a runner that exits cancels its pending requests and marks the run failed', async () => {
  assert.equal((await call('POST', '/runs', { prompt: 'hi', cwd: '/definitely/not/here' })).status, 400);
  assert.equal((await call('POST', '/runs', { prompt: '  ', cwd: home })).status, 400);

  const started = await call('POST', '/runs', { prompt: 'Build the thing', cwd: home });
  assert.equal(started.status, 201);
  const runId = started.json.run.id as string;
  assert.equal(started.json.run.status, 'starting');
  await call('POST', `/runs/${runId}/report`, { sessionId: 'sess-R', status: 'running' });
  const reqId = (await call('POST', '/requests', { sessionId: 'sess-R', toolName: 'Bash', summary: 'Bash: x' })).json.id;

  exitRun?.(137);
  await sleep(50);
  const runs = (await call('GET', '/runs')).json.runs as { id: string; status: string; error?: string }[];
  assert.equal(runs.find((r) => r.id === runId)?.status, 'failed');
  const late = await call('POST', `/requests/${reqId}/decision`, { behavior: 'allow' });
  assert.equal(late.status, 409);
  assert.equal(late.json.status, 'cancelled');
});

test('the SSE snapshot carries sessions, requests and runs', async () => {
  const snapshot = await new Promise<any>((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/stream', headers: { 'x-agent-tower-token': config.token } }, (res) => {
      res.setEncoding('utf8');
      res.once('data', (chunk: string) => { req.destroy(); resolve(JSON.parse(chunk.split('\n').find((l) => l.startsWith('data: '))!.slice(6))); });
    });
    req.on('error', reject);
  });
  assert.ok(Array.isArray(snapshot.sessions) && Array.isArray(snapshot.requests) && Array.isArray(snapshot.runs));
  assert.ok(snapshot.requests.length > 0);
});

async function runStatus(runId: string, wanted: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const run = ((await call('GET', '/runs')).json.runs as { id: string; status: string }[]).find((r) => r.id === runId);
    if (run?.status === wanted) return;
    await sleep(25);
  }
  throw new Error(`run never reached ${wanted}`);
}

test('follow-up messages: a message sent from the widget reaches the SDK input stream; the run waits (idle) between turns', async () => {
  const created = await call('POST', '/runs', { cwd: os.tmpdir(), prompt: 'first question' });
  const runId = created.json.run.id as string;
  const seen: string[] = [];
  const sdk: Sdk = {
    async *query({ prompt }) {
      yield { type: 'system', subtype: 'init', session_id: 'sess-follow' };
      const input = (prompt as AsyncIterable<{ message: { content: string } }>)[Symbol.asyncIterator]();
      seen.push((await input.next()).value.message.content);
      yield { type: 'result', subtype: 'success', session_id: 'sess-follow' };
      seen.push((await input.next()).value.message.content);
      yield { type: 'result', subtype: 'success', session_id: 'sess-follow' };
    },
  };
  const done = runSession(sdk, client(), { runId, cwd: os.tmpdir(), prompt: 'first question' }, new AbortController());

  await runStatus(runId, 'idle');
  assert.deepEqual(seen, ['first question']);
  assert.equal((await call('POST', `/runs/${runId}/message`, { text: '   ' })).status, 400);
  assert.equal((await call('POST', '/runs/nope/message', { text: 'hi' })).status, 404);
  assert.equal((await call('POST', `/runs/${runId}/message`, { text: 'and then this' })).status, 200);

  assert.equal(await done, 'finished');
  assert.deepEqual(seen, ['first question', 'and then this']);
  assert.equal((await call('POST', `/runs/${runId}/message`, { text: 'too late' })).status, 409, 'a finished run takes no more messages');
});
