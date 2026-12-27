import test from 'node:test';
import assert from 'node:assert/strict';
import { STATE, TASK_TYPES } from '../../src/shared/constants.js';
import { renderState } from '../../src/popup/state-view.js';

test('popup shows queue, errors and limitations without private fields', () => {
  const snapshot = { tasks: [{ state: STATE.QUEUED, token: 'private' },
    { state: STATE.FAILED, error: 'Ошибка' }, { state: STATE.ABANDONED }] };
  const view = renderState(snapshot, { max_wait_s: 555, types: { [TASK_TYPES.RECAPTCHA_V3]: true } });
  assert.match(view.summary, /очереди: 1/);
  assert.equal(view.rows.length, 2);
  assert.equal(view.rows[1].error, 'Ошибка');
  assert.doesNotMatch(JSON.stringify(view), /private/);
  for (const pattern of [/ключ/, /555/, /экспериментально/, /выключено/]) {
    assert.match(view.hints.join(' '), pattern);
  }
  assert.doesNotMatch(renderState(snapshot, { hasKey: true }).hints.join(' '), /ключ API/);
});
