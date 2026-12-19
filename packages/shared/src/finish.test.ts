import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY_STATE, reduce } from './index';
import type { Envelope, TowerState } from './index';

const SID = 'fin-1';
const at = (t: number, payload: Record<string, unknown>): Envelope =>
  ({ at: t, payload: { session_id: SID, cwd: '/p/proj', ...payload } as Envelope['payload'] });
const run = (...events: Envelope[]): TowerState => events.reduce(reduce, EMPTY_STATE);

test('Stop keeps a short, markup-free excerpt of the last reply', () => {
  const s = run(at(1, { hook_event_name: 'Stop', last_assistant_message: `<b>Done.</b> ${'word '.repeat(80)}` })).sessions[SID];
  assert.ok(s?.lastMessage?.startsWith('Done. word'));
  assert.ok((s?.lastMessage?.length ?? 0) <= 200);
});

test('Stop without a message keeps the earlier excerpt', () => {
  const s = run(
    at(1, { hook_event_name: 'Stop', last_assistant_message: 'First result' }),
    at(2, { hook_event_name: 'Stop' }),
  ).sessions[SID];
  assert.equal(s?.lastMessage, 'First result');
});

test('an approved permission counts once, with the time Claude waited', () => {
  const s = run(
    at(1000, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } }),
    at(4000, { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }),
  ).sessions[SID];
  assert.deepEqual(s?.counts, { approvals: 1, denied: 0, waitedMs: 3000 });
});

test('a permission that ends without the tool running counts as denied', () => {
  const s = run(
    at(1000, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }),
    at(2000, { hook_event_name: 'PermissionDenied', tool_name: 'Bash' }),
  ).sessions[SID];
  assert.deepEqual(s?.counts, { approvals: 0, denied: 1, waitedMs: 1000 });
});

test('a dialog denial reported as Interrupt counts as denied', () => {
  const s = run(
    at(1000, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'mkdir qa-shell-dir' } }),
    at(2500, { hook_event_name: 'Interrupt', reason: 'permission_denied' }),
  ).sessions[SID];
  assert.deepEqual(s?.counts, { approvals: 0, denied: 1, waitedMs: 1500 });
});

test('a question wait adds time but no approval', () => {
  const s = run(
    at(1000, { hook_event_name: 'Notification', notification_type: 'elicitation_dialog', message: 'Which?' }),
    at(6000, { hook_event_name: 'UserPromptSubmit', prompt: 'this one' }),
  ).sessions[SID];
  assert.deepEqual(s?.counts, { approvals: 0, denied: 0, waitedMs: 5000 });
});

test('events without a wait leave counts unset', () => {
  const s = run(at(1, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/a' } })).sessions[SID];
  assert.equal(s?.counts, undefined);
});
