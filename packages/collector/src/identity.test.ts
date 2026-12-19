import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

const HOOK = path.resolve(__dirname, '../../hook/dist/agent-tower-hook.js');
const PERMISSION_HOOK = path.resolve(__dirname, '../../hook/dist/agent-tower-permission-hook.js');
const TOKEN = 't'.repeat(64);

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)));
}

function run(script: string, home: string, port: number, payload: unknown): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(port) },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout }));
    child.stdin.end(JSON.stringify(payload));
  });
}

test('board hook does not send the token to a listener that cannot prove it is the collector', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-id-'));
  fs.writeFileSync(path.join(home, 'token'), `${TOKEN}\n`);
  const seen: string[] = [];
  const impostor = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} token=${req.headers['x-agent-tower-token'] ?? ''}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await listen(impostor);
  const result = await run(HOOK, home, port, { session_id: 's-fake', hook_event_name: 'Stop', cwd: '/tmp' });
  impostor.closeAllConnections();
  impostor.close();
  assert.equal(result.code, 0);
  assert.equal(seen.some((line) => line.includes(`token=${TOKEN}`)), false);
  assert.ok(fs.existsSync(path.join(home, 'spool.jsonl')));
  fs.rmSync(home, { recursive: true, force: true });
});

test('permission hook does not send the token to a listener that cannot prove it is the collector', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-id-'));
  fs.writeFileSync(path.join(home, 'token'), `${TOKEN}\n`);
  const seen: string[] = [];
  const impostor = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} token=${req.headers['x-agent-tower-token'] ?? ''}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await listen(impostor);
  const result = await run(PERMISSION_HOOK, home, port, {
    session_id: 'p-fake', hook_event_name: 'PermissionRequest', cwd: '/tmp', tool_name: 'Bash', tool_input: { command: 'ls' },
  });
  impostor.closeAllConnections();
  impostor.close();
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(seen.some((line) => line.includes(`token=${TOKEN}`)), false);
  fs.rmSync(home, { recursive: true, force: true });
});
