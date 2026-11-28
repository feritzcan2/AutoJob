import test from 'node:test';
import assert from 'node:assert/strict';
import {initials} from '../src/workspace-switcher.js';

test('a workspace avatar shows the initials of the first two words', () => {
  assert.equal(initials('İrem Özyurt Özcan'), 'İÖ');
  assert.equal(initials('ferit özcan'), 'FÖ');
  assert.equal(initials('jobs'), 'J');
  assert.equal(initials('  (Berlin) search'), 'BS');
  assert.equal(initials(''), '');
});
