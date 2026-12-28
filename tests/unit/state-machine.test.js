import test from 'node:test';
import assert from 'node:assert/strict';
import { STATE as S } from '../../src/shared/constants.js';
import { TRANSITIONS, nextState, canTransition, isTerminal } from '../../src/background/state-machine.js';

test('all states covered, only legal transitions advance', () => {
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), Object.values(S).sort());
  const path = [S.IDLE, S.DETECTED, S.QUEUED, S.SUBMITTED, S.POLLING, S.TOKEN_READY, S.INJECTED, S.PAGE_PASSED];
  for (const [i, state] of path.slice(1).entries()) assert.equal(nextState(path[i], state), state);
  assert.equal(canTransition(S.QUEUED, S.TOKEN_READY), false);
  assert.equal(nextState(S.POLLING, S.INJECTED), S.POLLING);
  for (const end of [S.FAILED, S.ABANDONED, S.UNKNOWN, S.PAGE_PASSED, S.SOLVED]) {
    assert.ok(isTerminal(end));
    assert.equal(nextState(end, S.QUEUED), end);
    // Проход оспаривает только вернувшаяся капча; остальные итоги окончательны.
    assert.equal(canTransition(end, S.FAILED), end === S.PAGE_PASSED, end);
  }
});

test('expired retry requires remaining attempts', () => {
  assert.ok(canTransition(S.EXPIRED, S.QUEUED));
  assert.equal(nextState(S.EXPIRED, S.QUEUED), S.EXPIRED);
  for (const attempts of [1, 2, 3]) {
    assert.equal(nextState(S.EXPIRED, { to: S.QUEUED, attempts, max_attempts: 2 }),
      attempts === 1 ? S.QUEUED : S.EXPIRED);
  }
});
