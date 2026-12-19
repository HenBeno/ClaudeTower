import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadConfig, type CollectorConfig } from './config';
import { createServer, defaultDeps } from './http';
import { vscodeLaunch, type Opener } from './focus';
import { Store } from './store';
import { WindowRegistry } from './windows';

const PORT = 47800 + Math.floor(Math.random() * 90);
let home: string;
let projectDir: string;
let config: CollectorConfig;
let store: Store;
let server: http.Server;
const calls: string[] = [];
const HOSTED_PID = 4242;
const opener: Opener = {
  bringToFront: async (f) => void calls.push(`front:${f}`),
  openProject: async (f) => void calls.push(`open:${f}`),
  focusHost: async (pid) => { calls.push(`host:${pid}`); return pid === HOSTED_PID; },
  hostKind: async (pid) => (pid === HOSTED_PID ? 'terminal' : undefined),
};

function call(method: string, url: string, body?: unknown, token = config.token): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: url, method, headers: { 'x-agent-tower-token': token, 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (c: Buffer) => (data += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: data ? JSON.parse(data) : undefined }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** Plays the role of the VS Code extension: listens for commands and acks with `answer`. */
function fakeExtension(windowId: string, answer: boolean | 'silent') {
  const received: { id: string; claudePid?: number }[] = [];
  const req = http.get({ host: '127.0.0.1', port: PORT, path: `/windows/${windowId}/commands`, headers: { 'x-agent-tower-token': config.token } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      for (const line of chunk.split('\n').filter((l) => l.startsWith('data: '))) {
        const cmd = JSON.parse(line.slice(6));
        received.push(cmd);
        if (answer !== 'silent') void call('POST', `/windows/${windowId}/ack`, { commandId: cmd.id, ok: answer });
      }
    });
  });
  return {
    received,
    close: async () => {
      req.destroy();
      await call('DELETE', `/windows/${encodeURIComponent(windowId)}`);
    },
  };
}

const register = (windowId: string, folder: string) => call('POST', '/windows', { windowId, folders: [folder], terminals: [{ name: 'zsh', pid: 100 }] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function seedSession(id: string, cwd: string, extra: { windowId?: string; pid?: number } = {}): void {
  store.ingestRaw({ at: Date.now(), ...extra, payload: { session_id: id, hook_event_name: 'UserPromptSubmit', cwd, prompt: 'work' } });
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-focus-'));
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-proj-'));
  config = loadConfig({ AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: String(PORT), AGENT_TOWER_WEB_DIR: home } as NodeJS.ProcessEnv);
  store = new Store(config.stateFile);
  server = createServer(config, store, { ...defaultDeps(config), windows: new WindowRegistry(), opener });
  await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));
});

after(() => {
  server.close();
  store.flush();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

test('three windows: focus goes to the right window and terminal, no new session opened', async () => {
  const a = fakeExtension('win-A', true);
  const b = fakeExtension('win-B', true);
  const c = fakeExtension('win-C', true);
  await sleep(100);
  await register('win-A', '/work/alpha');
  await register('win-B', '/work/beta');
  await register('win-C', '/work/gamma');
  seedSession('s-beta', '/work/beta/sub', { windowId: 'win-B', pid: 4242 });
  calls.length = 0;

  const res = await call('POST', '/sessions/s-beta/focus');
  assert.deepEqual(res.json, { result: 'focused', windowId: 'win-B' });
  assert.equal(b.received.length, 1);
  assert.equal(b.received[0]?.claudePid, 4242);
  assert.equal(a.received.length + c.received.length, 0, 'other windows are not disturbed');
  assert.deepEqual(calls, ['front:/work/beta'], 'only brings the window forward; never opens a session');
  await Promise.all([a, b, c].map((x) => x.close()));
});

test('without a windowId the window is found by workspace folder', async () => {
  const d = fakeExtension('win-D', true);
  await sleep(100);
  await register('win-D', '/work/delta');
  seedSession('s-delta', '/work/delta', { pid: 7 });
  const res = await call('POST', '/sessions/s-delta/focus');
  assert.deepEqual(res.json, { result: 'focused', windowId: 'win-D' });
  await d.close();
});

test('a Windows workspace folder finds the session that lives inside it', async () => {
  const w = fakeExtension('win-W', true);
  await sleep(100);
  const folder = 'C:\\Users\\henbe\\agent-tower-qa';
  await register('win-W', folder);
  seedSession('s-win', 'c:/Users/henbe/agent-tower-qa/src', { pid: 8 });
  const targets = await call('GET', '/targets');
  assert.equal((targets.json.targets as Record<string, string>)['s-win'], 'vscode');
  const res = await call('POST', '/sessions/s-win/focus');
  assert.deepEqual(res.json, { result: 'focused', windowId: 'win-W' });
  await w.close();
});

test('terminal was closed: window declines, we offer to open the project and open nothing by ourselves', async () => {
  const e = fakeExtension('win-E', false);
  await sleep(100);
  await register('win-E', projectDir);
  seedSession('s-closed', projectDir, { windowId: 'win-E', pid: 99 });
  calls.length = 0;

  const res = await call('POST', '/sessions/s-closed/focus');
  assert.deepEqual(res.json, { result: 'no_terminal', canOpenProject: true });
  assert.deepEqual(calls.filter((c) => !c.startsWith('host:')), [], 'no automatic open');

  const open = await call('POST', '/sessions/s-closed/open-project');
  assert.equal(open.status, 200);
  assert.deepEqual(calls.filter((c) => !c.startsWith('host:')), [`open:${projectDir}`]);
  await e.close();
});

test('no VS Code window: falls back to the app hosting the process (Claude app / Terminal / iTerm)', async () => {
  seedSession('s-hosted', projectDir, { pid: HOSTED_PID });
  calls.length = 0;
  const res = await call('POST', '/sessions/s-hosted/focus');
  assert.deepEqual(res.json, { result: 'focused', via: 'host' });
  assert.deepEqual(calls, [`host:${HOSTED_PID}`]);
});

test('/targets tells where each jump would go: VS Code, the hosting app, or unknown', async () => {
  const tWin = fakeExtension('win-T', true);
  await sleep(100);
  await register('win-T', '/work/target');
  seedSession('t-code', '/work/target/sub', { pid: 31 });
  seedSession('t-term', '/elsewhere/a', { pid: HOSTED_PID });
  seedSession('t-none', '/elsewhere/b', { pid: 32 });
  seedSession('t-nopid', '/elsewhere/c');
  const res = await call('GET', '/targets');
  assert.equal(res.json.targets['t-code'], 'vscode');
  assert.equal(res.json.targets['t-term'], 'terminal');
  assert.equal(res.json.targets['t-none'], 'unknown');
  assert.equal(res.json.targets['t-nopid'], 'unknown');
  await tWin.close();
});

test('no registered window at all: no_terminal, never throws', async () => {
  seedSession('s-orphan', projectDir);
  const res = await call('POST', '/sessions/s-orphan/focus');
  assert.deepEqual(res.json, { result: 'no_terminal', canOpenProject: true });
});

test('an extension that never acks times out as no_terminal', async () => {
  const f = fakeExtension('win-F', 'silent');
  await sleep(100);
  await register('win-F', '/work/zeta');
  seedSession('s-slow', '/work/zeta', { windowId: 'win-F' });
  const res = await call('POST', '/sessions/s-slow/focus');
  assert.equal(res.json.result, 'no_terminal');
  await f.close();
});

test('Windows VS Code launch uses Code.exe and keeps a shell-like folder as one argument', () => {
  const folder = 'C:\\proj&calc';
  const launch = vscodeLaunch(folder, {
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
    exists: (file: string) => file.endsWith(`${path.sep}Code.exe`) || file.endsWith('/Code.exe') || file.endsWith('\\Code.exe'),
  });
  assert.ok(launch);
  assert.equal(launch.bin.toLowerCase().includes('cmd'), false);
  assert.match(launch.bin, /Code\.exe$/);
  assert.deepEqual(launch.args, [folder]);
});

test('Windows VS Code launch refuses to fall back to cmd when Code.exe is missing', () => {
  const launch = vscodeLaunch('C:\\proj', {
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
    exists: () => false,
  });
  assert.equal(launch, undefined);
});

test('open-project refuses missing folders; bad input and missing token are rejected', async () => {
  seedSession('s-gone', '/definitely/not/here');
  assert.equal((await call('POST', '/sessions/s-gone/open-project')).status, 400);
  assert.equal((await call('POST', '/sessions/nope/focus')).status, 404);
  assert.equal((await call('POST', '/windows', { windowId: '../x', folders: [] })).status, 400);
  assert.equal((await call('POST', '/windows', { windowId: 'ok' }, 'wrong-token')).status, 401);
});
