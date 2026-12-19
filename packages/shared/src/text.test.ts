import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basename } from './text';

test('basename returns the last segment of Unix and Windows paths', () => {
  assert.equal(basename('/Users/me/proj'), 'proj');
  assert.equal(basename('C:\\Users\\henbe\\AppData\\Local\\Temp\\agent-tower-qa'), 'agent-tower-qa');
  assert.equal(basename('C:\\Users\\henbe\\proj\\'), 'proj');
  assert.equal(basename('proj'), 'proj');
});
