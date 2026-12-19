import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Store } from './store';

test('load repairs titles saved with markup by older versions; clean titles are untouched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-store-'));
  const file = path.join(dir, 'state.json');
  const base = { cwd: '/w/p', project: 'p', status: 'working', titled: true };
  fs.writeFileSync(file, JSON.stringify({
    sessions: {
      a: { ...base, sessionId: 'a', title: '<agent-message from="ae2"> [Subagent hand-bac…' },
      b: { ...base, sessionId: 'b', title: 'fix the login bug' },
    },
    events: {},
  }));
  const store = new Store(file);
  store.load();
  assert.equal(store.snapshot.sessions.a?.title, '[Subagent hand-bac…');
  assert.equal(store.snapshot.sessions.b?.title, 'fix the login bug');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('load repairs a Windows project saved as the full path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tower-store-'));
  const file = path.join(dir, 'state.json');
  const cwd = 'C:\\Users\\henbe\\AppData\\Local\\Temp\\agent-tower-qa';
  fs.writeFileSync(file, JSON.stringify({
    sessions: {
      untitled: { sessionId: 'untitled', cwd, project: cwd, title: cwd, titled: false, status: 'idle' },
      titled: { sessionId: 'titled', cwd, project: cwd, title: 'fix the login bug', titled: true, status: 'working' },
    },
    events: {},
  }));
  const store = new Store(file);
  store.load();
  assert.equal(store.snapshot.sessions.untitled?.project, 'agent-tower-qa');
  assert.equal(store.snapshot.sessions.untitled?.title, 'agent-tower-qa');
  assert.equal(store.snapshot.sessions.titled?.project, 'agent-tower-qa');
  assert.equal(store.snapshot.sessions.titled?.title, 'fix the login bug');
  fs.rmSync(dir, { recursive: true, force: true });
});
