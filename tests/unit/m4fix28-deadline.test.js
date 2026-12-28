// Срок детекции в стенде. Тест идёт 15 с: expect.poll считает время по часам процесса, подменить их
// нельзя, а короткий срок из параметра не доказал бы настоящего. Файл отдельный: идёт рядом с остальными.
import assert from 'node:assert/strict';
import test from 'node:test';
import { STATE } from '../../src/shared/constants.js';
import { injectedTaskOf } from '../e2e/navigation.mjs';
import { ABSENT } from '../e2e/safe.mjs';

const TYPE = 'image_text';
const LATE_MS = 18_000; // после срока детекции (15 с), но задолго до срока решения (200 с)

test('виджет объявлен позже срока детекции: сценарий падает, даже если ответ потом вписан', async () => {
  const event = type => ({ name: 'status', type, taskId: 1, state: STATE.INJECTED, cause: ABSENT,
    dom: { type, state: STATE.INJECTED, cause: ABSENT, taskId: 1 } });
  const journal = [event('turnstile')]; // чужой виджет срок не останавливает
  const late = setTimeout(() => journal.push(event(TYPE)), LATE_MS);
  try {
    await assert.rejects(injectedTaskOf({ journal }, TYPE), /расширение объявило виджет/);
  } finally {
    clearTimeout(late);
  }
});
