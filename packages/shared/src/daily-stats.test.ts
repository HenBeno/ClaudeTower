import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY_STATE, EMPTY_STATS, commandLabel, dayKey, estimateCost, parseStats, priceFor, recordEvent, recordUsage, reduce } from './index';
import type { DailyStats, Envelope, TowerState } from './index';

const T0 = new Date(2026, 11, 17, 10, 0, 0).getTime();
const ev = (dt: number, payload: Record<string, unknown>): Envelope =>
  ({ at: T0 + dt, payload: { session_id: 's1', cwd: '/p/x', ...payload } as Envelope['payload'] });

function play(...events: Envelope[]): DailyStats {
  let state: TowerState = EMPTY_STATE;
  let stats = EMPTY_STATS;
  for (const e of events) {
    const before = state.sessions[e.payload.session_id];
    state = reduce(state, e);
    stats = recordEvent(stats, before, state.sessions[e.payload.session_id]!, e);
  }
  return stats;
}

test('commandLabel keeps program and subcommand only', () => {
  assert.equal(commandLabel('Bash', { command: 'git push origin main --force' }), 'git push');
  assert.equal(commandLabel('Bash', { command: 'API_KEY=abc npm test -- --watch' }), 'npm test');
  assert.equal(commandLabel('Bash', { command: 'sudo /usr/bin/rm -rf /tmp/x' }), 'rm');
  assert.equal(commandLabel('Bash', { command: 'C:\\Users\\henbe\\bin\\git.exe push origin main' }), 'git.exe push');
  assert.equal(commandLabel('Edit', { file_path: '/a' }), 'Edit');
  assert.equal(commandLabel('mcp__terminal__run_in_terminal', { command: 'x' }), 'run_in_terminal');
  assert.equal(commandLabel('mcp__claude-in-chrome__navigate', {}), 'navigate');
});

test('a day counts new sessions, approvals with labels, denials and waits', () => {
  const stats = play(
    ev(0, { hook_event_name: 'SessionStart' }),
    ev(1000, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'git push' } }),
    ev(5000, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'git push' } }),
    ev(6000, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }),
    ev(8000, { hook_event_name: 'PermissionDenied', tool_name: 'Bash' }),
  );
  assert.deepEqual(stats.days[dayKey(T0)], { sessions: 1, approvals: 1, denied: 1, waitedMs: 6000, commands: { 'git push': 1 }, tokens: 0, costUsd: 0 });
});

test('usage growth is added once to the day it was read', () => {
  const a = { input: 10, output: 20, cacheWrite: 0, cacheRead: 70, costUsd: 0.5 };
  const b = { ...a, output: 120, costUsd: 0.75 };
  const stats = recordUsage(recordUsage(EMPTY_STATS, undefined, a, T0), a, b, T0);
  assert.equal(stats.days[dayKey(T0)]?.tokens, 200);
  assert.equal(stats.days[dayKey(T0)]?.costUsd, 0.75);
});

test('only the last 30 days are kept and junk on disk is dropped', () => {
  const days = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`2026-01-${String(i + 1).padStart(2, '0')}`, { sessions: 1 }]));
  const parsed = parseStats({ days: { ...days, nonsense: { sessions: 9 } } });
  assert.equal(Object.keys(parsed.days).length, 30);
  assert.equal(parsed.days.nonsense, undefined);
});

test('pricing matches model ids with suffixes and never guesses unknown ones', () => {
  assert.equal(priceFor('claude-opus-5-5')?.input, 4);
  assert.equal(priceFor('claude-opus-5')?.input, 5);
  assert.equal(priceFor('claude-sonnet-4-6[1m]')?.input, 3);
  assert.equal(priceFor('claude-haiku-4-5-20251001')?.input, 1);
  assert.equal(priceFor('gpt-x'), undefined);
  const cost = estimateCost('claude-opus-5-5', { input: 1e6, output: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 0, cacheRead: 1e6 });
  assert.equal(cost, 4 + 20 + 5 + 0.2);
});

test('stored full MCP names are shortened and merged on load', () => {
  const parsed = parseStats({ days: { '2026-12-17': { commands: { mcp__terminal__run_in_terminal: 1, run_in_terminal: 2 } } } });
  assert.deepEqual(parsed.days['2026-12-17']?.commands, { run_in_terminal: 3 });
});
