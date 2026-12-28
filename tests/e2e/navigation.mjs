// Цикл с настоящей навигацией. Документ с виджетом исчезает, поэтому проход подтверждает фон (SPEC §7.5),
// и важно, КОГДА он это делает: раньше конца загрузки страницы результата прохода быть не может.
import { STATE, TIMING } from '../../src/shared/constants.js';
import { expectOnlyToken, expectPresent, expectTasks, FIELD, SELECTOR, SILENCE_MS, tokenOf } from './assertions.mjs';
import { NO_TASK } from './background.mjs';
import { StandError } from './captures.mjs';
import { eventually, expect, SOLVE_TIMEOUT_MS, STEP_TIMEOUT_MS, widgetOf } from './helpers.mjs';
import { eventProblems } from './journal.mjs';
import { ABSENT, readWidget } from './safe.mjs';
import { readUntil } from './wait.mjs';

const DETECT_TIMEOUT_MS = STEP_TIMEOUT_MS; // первое событие от сервиса не зависит: виджет только найден
const PASS_TIMEOUT_MS = 10_000;
// Чтение, начатое перед самой отправкой, виснет вместе с документом: дольше не ждём, спрашиваем заново.
const READ_MS = 2_000;
const FINAL = new Set([STATE.INJECTED, STATE.FAILED]);
// Новый документ уже на месте, а фон узнаёт о нём отдельным событием: даём ему дойти.
const COMMIT_SETTLE_MS = 500;
// Дольше стенд навигацию не держит: после NAV_WAIT_MS прохода не будет уже по его вине.
const HOLD_LIMIT_MS = TIMING.NAV_WAIT_MS - 3_000;
const SENT = 'отправлена';
const WAITING = 'ждём';

// Без причины отказ выглядел бы как таймаут в 200 с.
async function progress({ submits }, scope, type) {
  if (submits.length) return SENT;
  // Документ мог уйти между проверкой и чтением — следующий опрос увидит отправку.
  const seen = await readUntil(() => readWidget(widgetOf(scope, type)), READ_MS);
  return seen?.state === STATE.FAILED ? `отказ: ${seen.cause}` : WAITING;
}

/**
 * Номер задачи, чей ответ вписан. Форма ушла, а навигацию держит стенд: прочитать атрибуты из такого
 * документа снаружи нельзя. Поэтому их снимает слушатель журнала в самый момент anticaptcha:status, и
 * сверяются оба следа (SPEC §10): событие приходит и без маркера, если узел виджета убран.
 */
export async function injectedTaskOf({ journal }, type) {
  const statuses = () => journal.filter(event => event.name === 'status' && event.type === type);
  const final = () => statuses().find(({ state }) => FINAL.has(state));
  await eventually(() => statuses().length > 0, `расширение объявило виджет ${type}`, DETECT_TIMEOUT_MS).toBe(true);
  await eventually(() => Boolean(final()), `страница узнала исход виджета ${type}`, SOLVE_TIMEOUT_MS).toBe(true);
  const { state, cause, taskId, dom } = final();
  expect(state === STATE.INJECTED && cause === ABSENT, `ответ вписан; состояние: ${state}, причина: ${cause}`).toBe(true);
  expect(taskId !== null, 'в событии есть номер задачи').toBe(true);
  expect(dom !== null, 'узел виджета в момент события на месте').toBe(true);
  expect(dom, 'атрибуты виджета в момент события').toEqual({ type, state: STATE.INJECTED, cause: ABSENT, taskId });
  return taskId;
}

/**
 * Навигация по шагам: page_passed обязан появиться после конца загрузки, а не от самой отправки и не
 * от смены документа. До gates.complete.open() загрузка заведомо не закончена.
 */
export async function walkNavigation({ submits, gates, page }, background, { taskId, type, scope, passMs = PASS_TIMEOUT_MS }) {
  const reaches = state => eventually(() => background.stateOf(taskId), `состояние задачи ${taskId} в фоне`, passMs)
    .toBe(state);
  await reaches(STATE.INJECTED); // форма ушла, ответа ещё нет
  gates.commit.open();
  await expectPresent(scope.locator(SELECTOR.RESULT_PAGE), 'фрейм сменил документ');
  await page.waitForTimeout(COMMIT_SETTLE_MS);
  expect(await background.stateOf(taskId), 'документ сменился, но не загружен: прохода ещё нет').toBe(STATE.INJECTED);
  expect(await background.shows(taskId, type, STATE.PAGE_PASSED), 'popup объявил проход до конца загрузки').toBe(false);

  if (Date.now() - submits[0].at > HOLD_LIMIT_MS) throw new StandError('навигацию держали дольше, чем её ждёт расширение');
  gates.complete.open();
  await reaches(STATE.PAGE_PASSED);
  await eventually(() => background.shows(taskId, type, STATE.PAGE_PASSED), 'popup показал проход', passMs).toBe(true);
}

/** Проход уже подтверждён. До конца окна тишины нет ни второй отправки, ни второй задачи, ни отказа. */
export async function expectPassKept({ page, service, submits, journal }, background, taskId) {
  await page.waitForTimeout(SILENCE_MS);
  expect(submits.length, 'число отправок формы').toBe(1);
  expectTasks({ service }, [taskId]);
  expect(eventProblems(journal, [{ taskId, place: null, mayMiss: true }]), 'расхождения в событиях страницы').toEqual([]);
  expect([STATE.PAGE_PASSED, NO_TASK], 'проход не отозван').toContain(await background.stateOf(taskId));
}

/** Цикл с настоящей навигацией (navigate и hold): фон и popup подтвердили page_passed этой задачи. */
export async function expectPagePassed(stand, type, scope = stand.page) {
  const { service, submits } = stand;
  let outcome;
  await eventually(async () => ((outcome = await progress(stand, scope, type)) === WAITING ? WAITING : ''),
    `форма с ${type} отправлена`, SOLVE_TIMEOUT_MS).toBe('');
  expect(outcome).toBe(SENT);
  expect(service.created.length, 'создана одна задача').toBe(1);
  const taskIds = service.created;
  const [taskId] = taskIds;
  expectTasks(stand, taskIds);
  const background = await stand.background();
  await walkNavigation(stand, background, { taskId, type, scope });

  // Номер взят из учёта: виджета уже нет. Чья это задача, доказывает тело — токен в нём именно её.
  expectOnlyToken(submits[0].fields.getAll(FIELD[type]), await tokenOf(taskId), 'тело сабмита');
  await expectPassKept(stand, background, taskId);
  return submits[0];
}
