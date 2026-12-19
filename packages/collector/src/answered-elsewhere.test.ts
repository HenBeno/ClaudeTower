import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { RequestBroker } from './broker';
import { loadConfig, type CollectorConfig } from './config';
import { createServer, defaultDeps } from './http';
import { Store } from './store';

const PORT = 47600 + Math.floor(Math.random() * 90);
let home: string;
let config: CollectorConfig;
let server: http.Server;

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

const hookEvent = (sessionId: string, name: string, extra: Record<string, unknown> = {}) =>
  call('POST', '/events', { at: Date.now() + 50, payload: { session_id: sessionId, hook_event_name: name, cwd: '/tmp', ...extra } });
const ask = async (sessionId: string, toolName: string) =>
  (await call('POST', '/requests', { sessionId, toolName, toolInput: { command: 'ls' } })).json.id as string;
const statusOf = async (id: string) => ((await call('GET', '/requests')).json.requests as any[]).find((r) => r.id === id)?.status;

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-else-'));
  config = loadConfig({ AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT), AGENT_TOWER_WEB_DIR: home } as NodeJS.ProcessEnv);
  server = createServer(config, new Store(config.stateFile), defaultDeps(config));
  await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('approving in Claude Code itself clears the request: the tool finishing cancels the matching pending request only', async () => {
  const bash = await ask('else-1', 'Bash');
  const edit = await ask('else-1', 'Edit');
  const other = await ask('else-2', 'Bash');

  await hookEvent('else-1', 'PostToolUse', { tool_name: 'Bash' });
  assert.equal(await statusOf(bash), 'cancelled');
  assert.equal(await statusOf(edit), 'pending', 'a different tool of the same session is untouched');
  assert.equal(await statusOf(other), 'pending', 'another session is untouched');

  await hookEvent('else-1', 'PermissionDenied', { tool_name: 'Edit' });
  assert.equal(await statusOf(edit), 'cancelled', 'denying in Claude Code clears it too');
  await call('POST', `/requests/${other}/cancel`, {});
});

test('the turn ending (or a new prompt, or the session closing) clears everything the session still had pending', async () => {
  for (const name of ['Stop', 'Interrupt', 'UserPromptSubmit', 'SessionEnd']) {
    const id = await ask(`else-turn-${name}`, 'Bash');
    await hookEvent(`else-turn-${name}`, name, { prompt: 'x' });
    assert.equal(await statusOf(id), 'cancelled', name);
  }
});

test('a late PreToolUse never cancels a fresh request (hook events can arrive out of order)', async () => {
  const id = await ask('else-late', 'Bash');
  await hookEvent('else-late', 'PreToolUse', { tool_name: 'Bash' });
  assert.equal(await statusOf(id), 'pending');
  await call('POST', `/requests/${id}/cancel`, {});
});

test('requests past their deadline are cancelled by the expiry sweep', () => {
  const broker = new RequestBroker();
  const now = 1_000_000;
  const late = broker.create({ sessionId: 's', kind: 'permission', toolName: 'Bash', summary: 'x', expiresAt: now - 60_000 }, now - 120_000);
  const fresh = broker.create({ sessionId: 's', kind: 'permission', toolName: 'Bash', summary: 'y', expiresAt: now + 30_000 }, now);
  const runner = broker.create({ sessionId: 's', kind: 'permission', toolName: 'Bash', summary: 'z' }, now - 999_999);
  broker.expireOverdue(now);
  assert.equal(broker.get(late.id)?.status, 'cancelled');
  assert.equal(broker.get(fresh.id)?.status, 'pending');
  assert.equal(broker.get(runner.id)?.status, 'pending', 'no deadline: runner requests wait as long as the run lives');
});
