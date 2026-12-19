import { test } from 'node:test';
import assert from 'node:assert/strict';
import { folderContains, parseRegistration } from './windows';

test('registration keeps Windows workspace folders and drops relative paths', () => {
  const parsed = parseRegistration({
    windowId: 'win-1',
    folders: ['C:\\Users\\henbe\\agent-tower-qa', 'relative\\folder', '/Users/me/proj', 'C:escape'],
    terminals: [{ name: 'pwsh', pid: 42 }],
  });
  assert.deepEqual(parsed?.folders, ['C:\\Users\\henbe\\agent-tower-qa', '/Users/me/proj']);
});

test('folder match accepts a Windows cwd inside the workspace, ignoring slash and case', () => {
  assert.equal(folderContains('C:\\Users\\henbe\\Agent-Tower-QA', 'c:/Users/henbe/agent-tower-qa/src'), true);
  assert.equal(folderContains('C:\\work', 'C:\\work2'), false);
  assert.equal(folderContains('/work/delta', '/work/delta/sub'), true);
  assert.equal(folderContains('/work/delta', '/work/delta2'), false);
});
