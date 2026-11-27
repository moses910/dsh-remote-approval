import test from 'node:test';
import assert from 'node:assert/strict';

import { AcceptedDecisions } from '../src/ledger.js';

test('accept() is single-use: first true, replay false', () => {
  const ledger = new AcceptedDecisions();

  assert.equal(ledger.has('r1'), false);
  assert.equal(ledger.accept('r1'), true);
  assert.equal(ledger.has('r1'), true);
  assert.equal(ledger.accept('r1'), false, 'a replay must be refused');
  assert.equal(ledger.size, 1);
});

test('accept() tracks distinct request ids independently', () => {
  const ledger = new AcceptedDecisions();

  assert.equal(ledger.accept('r1'), true);
  assert.equal(ledger.accept('r2'), true);
  assert.equal(ledger.size, 2);
  assert.equal(ledger.accept('r1'), false);
});
