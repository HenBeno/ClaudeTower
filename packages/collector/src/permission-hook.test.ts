import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { loadConfig, type CollectorConfig } from './config';
import { createServer, defaultDeps } from './http';
import { Store } from './store';

const HOOK = path.resolve(__dirname, '../../hook/dist/agent-tower-permission-hook.js');
const PORT = 47800 + Math.floor(Math.random() * 90);
const DEAD_PORT = 47890;
const SHORT_WAIT_MS = 700;

let home: string;
let config: CollectorConfig;
let server: http.Server;

interface HookRun { code: number; stdout: string }

function runHook(payload: unknown, extraEnv: NodeJS.ProcessEnv = {}): Promise<HookRun> {
  return new Promise((resolve) => {
    const env = { ...process.env, AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT), ...extraEnv };
    const child = spawn(process.execPath, [HOOK], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout }));
    child.stdin.end(JSON.stringify(payload));
  });
}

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

async function pendingRequest(sessionId: string, attempts = 100): Promise<any> {
  for (let i = 0; i < attempts; i++) {
    const list = (await call('GET', '/requests')).json.requests as any[];
    const found = list.find((r) => r.sessionId === sessionId && r.status === 'pending');
    if (found) return found;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`no pending request for ${sessionId}`);
}

const permissionPayload = (sessionId: string, toolName: string, toolInput: unknown) => ({
  session_id: sessionId, hook_event_name: 'PermissionRequest', cwd: '/tmp', tool_name: toolName, tool_input: toolInput,
});

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-perm-'));
  config = loadConfig({ AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT), AGENT_TOWER_WEB_DIR: home } as NodeJS.ProcessEnv);
  server = createServer(config, new Store(config.stateFile), defaultDeps(config));
  await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('Allow from the widget becomes an allow decision for Claude Code', async () => {
  const run = runHook(permissionPayload('p-allow', 'Bash', { command: 'npm test', description: 'x' }));
  const req = await pendingRequest('p-allow');
  assert.equal(req.toolName, 'Bash');
  assert.match(req.summary, /npm test/);
  await call('POST', `/requests/${req.id}/decision`, { behavior: 'allow' });
  const { code, stdout } = await run;
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
});

test('the request carries a countdown deadline, the full command and a risk warning for the widget', async () => {
  const longCommand = `rm -rf ./build && echo ${'x'.repeat(400)}`;
  const run = runHook(permissionPayload('p-meta', 'Bash', { command: longCommand }), { AGENT_TOWER_PERMISSION_WAIT_MS: '20000' });
  const req = await pendingRequest('p-meta');
  assert.ok(req.expiresAt > Date.now() + 15000 && req.expiresAt <= Date.now() + 20000, 'expiresAt ~ now + wait');
  assert.equal(req.detail, longCommand, 'full command up to the cap, not the short summary');
  assert.match(req.risk.reason, /delet/i);
  await call('POST', `/requests/${req.id}/decision`, { behavior: 'deny' });
  await run;

  const safe = runHook(permissionPayload('p-safe', 'Bash', { command: 'npm test' }));
  const safeReq = await pendingRequest('p-safe');
  assert.equal(safeReq.risk, undefined);
  await call('POST', `/requests/${safeReq.id}/decision`, { behavior: 'allow' });
  await safe;
});

test('Deny from the widget becomes a deny decision with a message and no interrupt', async () => {
  const run = runHook(permissionPayload('p-deny', 'Bash', { command: 'rm -rf build' }));
  const req = await pendingRequest('p-deny');
  await call('POST', `/requests/${req.id}/decision`, { behavior: 'deny' });
  const out = JSON.parse((await run).stdout);
  assert.equal(out.hookSpecificOutput.decision.behavior, 'deny');
  assert.equal(typeof out.hookSpecificOutput.decision.message, 'string');
  assert.equal(out.hookSpecificOutput.decision.interrupt, false);
});

test('AskUserQuestion: the chosen answer goes back as updatedInput with the original questions', async () => {
  const questions = [{ question: 'Which DB?', header: 'DB', multiSelect: false, options: [{ label: 'SQLite', description: 'file' }, { label: 'Postgres', description: 'server' }] }];
  const run = runHook(permissionPayload('p-ask', 'AskUserQuestion', { questions }));
  const req = await pendingRequest('p-ask');
  assert.equal(req.kind, 'question');
  await call('POST', `/requests/${req.id}/decision`, { behavior: 'answer', answers: { 'Which DB?': 'Postgres' } });
  const out = JSON.parse((await run).stdout);
  assert.equal(out.hookSpecificOutput.decision.behavior, 'allow');
  assert.deepEqual(out.hookSpecificOutput.decision.updatedInput, { questions, answers: { 'Which DB?': 'Postgres' } });
});

test('Hebrew answer survives the Windows PowerShell pipe Claude Code uses', { skip: process.platform !== 'win32' }, async () => {
  const questions = [{ question: 'על איזו פלטפורמה תבדוק ב-Perfecto?', header: 'פלטפורמה', multiSelect: false, options: [{ label: 'אנדרואיד', description: 'אפליקציה' }, { label: 'iOS', description: 'אפליקציה' }] }];
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const command = [
    'try {',
    '$psi = New-Object System.Diagnostics.ProcessStartInfo;',
    `$psi.FileName = ${quote(process.execPath)};`,
    `$psi.Arguments = ${quote(`"${HOOK}"`)};`,
    '$psi.UseShellExecute = $false;',
    '$psi.RedirectStandardInput = $true;',
    '$psi.RedirectStandardOutput = $true;',
    '$psi.RedirectStandardError = $true;',
    '$psi.CreateNoWindow = $true;',
    '$p = [Diagnostics.Process]::Start($psi);',
    '$in = [Console]::OpenStandardInput();',
    '$ms = New-Object IO.MemoryStream;',
    '$in.CopyTo($ms);',
    '$bytes = $ms.ToArray();',
    '$p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length);',
    '$p.StandardInput.Close();',
    '$out = $p.StandardOutput.BaseStream;',
    '$stdout = [Console]::OpenStandardOutput();',
    '$buf = New-Object byte[] 4096;',
    'while (($n = $out.Read($buf, 0, $buf.Length)) -gt 0) { $stdout.Write($buf, 0, $n) };',
    '$stdout.Flush();',
    '$p.WaitForExit()',
    '} catch { } finally { if ($p -and -not $p.HasExited) { $p.Kill() } }; exit 0',
  ].join(' ');
  const run = new Promise<HookRun>((resolve) => {
    const env = { ...process.env, AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT) };
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout }));
    child.stdin.end(JSON.stringify(permissionPayload('p-ps', 'AskUserQuestion', { questions })));
  });
  const req = await pendingRequest('p-ps', 300);
  assert.equal(req.questions[0].question, 'על איזו פלטפורמה תבדוק ב-Perfecto?');
  await call('POST', `/requests/${req.id}/decision`, { behavior: 'answer', answers: { 'על איזו פלטפורמה תבדוק ב-Perfecto?': 'אנדרואיד' } });
  const { code, stdout } = await run;
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout).hookSpecificOutput.decision.updatedInput.answers, { 'על איזו פלטפורמה תבדוק ב-Perfecto?': 'אנדרואיד' });
});

test('Hebrew answers are written as ASCII \\u escapes (survive a Windows PowerShell code page) and parse back intact', async () => {
  const questions = [{ question: 'איזה מסד?', header: 'DB', multiSelect: false, options: [{ label: 'כן', description: 'x' }, { label: 'לא', description: 'y' }] }];
  const run = runHook(permissionPayload('p-he', 'AskUserQuestion', { questions }));
  const req = await pendingRequest('p-he');
  await call('POST', `/requests/${req.id}/decision`, { behavior: 'answer', answers: { 'איזה מסד?': 'כן' } });
  const { stdout } = await run;
  assert.ok(/^[\x00-\x7e]*$/.test(stdout), 'stdout must be pure ASCII');
  assert.deepEqual(JSON.parse(stdout).hookSpecificOutput.decision.updatedInput.answers, { 'איזה מסד?': 'כן' });
});

test('a multi-select answer is one comma-joined string, which is what Claude Code reads', async () => {
  const questions = [{ question: 'Which?', header: 'Pick', multiSelect: true, options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }] }];
  const run = runHook(permissionPayload('p-multi', 'AskUserQuestion', { questions }));
  const req = await pendingRequest('p-multi');
  await call('POST', `/requests/${req.id}/decision`, { behavior: 'answer', answers: { 'Which?': ['Red', 'Blue'] } });
  const answers = JSON.parse((await run).stdout).hookSpecificOutput.decision.updatedInput.answers;
  assert.deepEqual(answers, { 'Which?': 'Red, Blue' });
});

test('ExitPlanMode allow carries the original input back (these tools need updatedInput)', async () => {
  const input = { plan: 'do the thing' };
  const run = runHook(permissionPayload('p-plan', 'ExitPlanMode', input));
  const req = await pendingRequest('p-plan');
  await call('POST', `/requests/${req.id}/decision`, { behavior: 'allow' });
  assert.deepEqual(JSON.parse((await run).stdout).hookSpecificOutput.decision.updatedInput, input);
});

test('nobody answers in time: no output, exit 0 (Claude Code shows its normal dialog), request cancelled', async () => {
  const run = await runHook(permissionPayload('p-late', 'Bash', { command: 'ls' }), { AGENT_TOWER_PERMISSION_WAIT_MS: String(SHORT_WAIT_MS) });
  assert.deepEqual(run, { code: 0, stdout: '' });
  const list = (await call('GET', '/requests')).json.requests as any[];
  assert.equal(list.find((r) => r.sessionId === 'p-late')?.status, 'cancelled');
});

test('collector not running: no output, exit 0, immediately', async () => {
  const started = Date.now();
  const run = await runHook(permissionPayload('p-down', 'Bash', { command: 'ls' }), { AGENT_TOWER_PORT: String(DEAD_PORT) });
  assert.deepEqual(run, { code: 0, stdout: '' });
  assert.ok(Date.now() - started < 2000);
});

test('sessions started by the widget runner are skipped (the runner already asks through canUseTool)', async () => {
  const before = ((await call('GET', '/requests')).json.requests as any[]).length;
  const run = await runHook(permissionPayload('p-runner', 'Bash', { command: 'ls' }), { AGENT_TOWER_RUNNER: '1' });
  assert.deepEqual(run, { code: 0, stdout: '' });
  assert.equal(((await call('GET', '/requests')).json.requests as any[]).length, before);
});

test('tools with their own approval card in the app (desktop terminal) are left to that card', async () => {
  const before = ((await call('GET', '/requests')).json.requests as any[]).length;
  const run = await runHook(permissionPayload('p-term', 'mcp__terminal__run_in_terminal', { command: 'npm run dist' }));
  assert.deepEqual(run, { code: 0, stdout: '' });
  assert.equal(((await call('GET', '/requests')).json.requests as any[]).length, before);
});

test('garbage on stdin: no output, exit 0', async () => {
  const run = await new Promise<HookRun>((resolve) => {
    const child = spawn(process.execPath, [HOOK], { env: { ...process.env, AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT) }, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout }));
    child.stdin.end('not json');
  });
  assert.deepEqual(run, { code: 0, stdout: '' });
});

test('Claude Code ends the hook (dialog answered in the terminal): the request is withdrawn at once, exit 0', async () => {
  const env = { ...process.env, AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT) };
  const child = spawn(process.execPath, [HOOK], { env, stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? -1)));
  child.stdin.end(JSON.stringify(permissionPayload('p-term', 'Bash', { command: 'ls' })));
  const req = await pendingRequest('p-term');
  child.kill('SIGTERM');
  const code = await closed;
  // Node on Windows terminates the process, so the hook cannot run its signal handler or exit 0.
  if (process.platform !== 'win32') assert.equal(code, 0);
  const deadline = Date.now() + 5000;
  let status = '';
  while (Date.now() < deadline) {
    const list = (await call('GET', '/requests')).json.requests as any[];
    status = list.find((r) => r.id === req.id)?.status ?? '';
    if (status === 'cancelled') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(status, 'cancelled');
});

test('the request says what kind of action it is: badge, plain sentence, button verb, tone', async () => {
  const run = runHook(permissionPayload('p-kind', 'Bash', { command: 'git push origin release/2.4 --force-with-lease' }));
  const req = await pendingRequest('p-kind');
  assert.deepEqual(req.command, {
    kind: 'git', label: 'Git push · force', tone: 'danger',
    action: 'Push release/2.4 to origin, replacing remote history', allowLabel: 'Allow push',
  });
  await call('POST', `/requests/${req.id}/decision`, { behavior: 'deny' });
  await run;
});
