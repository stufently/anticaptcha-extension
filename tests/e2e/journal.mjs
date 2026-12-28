// Журнал событий SPEC §10. Записи лежат в Node: страница их не прочитает, не исправит и не удалит.
// Прислать лишнее событие она может, но это добавит запись, а набор сверяется целиком.
import { randomUUID } from 'node:crypto';
import { DOM_ATTR, TASK_TYPES } from '../../src/shared/constants.js';
import { pathOfUid } from '../../src/shared/uid.js';
import { isTaskId, parseTaskId } from './ledger.mjs';
import { ABSENT, safeCause, safeState, UNEXPECTED } from './safe.mjs';

const types = new Set(Object.values(TASK_TYPES));
const PATH = /^\d+(?:-\d+)*$/;
const MARKERS = { type: DOM_ATTR.WIDGET, state: DOM_ATTR.STATE, error: DOM_ATTR.ERROR, task: DOM_ATTR.TASK };

// Исполняется в каждом документе до скриптов страницы. Функцию доставки забираем себе, а имя убираем.
// Атрибуты читаем прямо в обработчике: позже документ с ушедшей формой стенду уже не ответит. Импортов
// на странице нет, поэтому обход пути повторён здесь; с containerOfUid() его сверяет юнит.
function listen({ binding, names, markers }) {
  const deliver = globalThis[binding];
  delete globalThis[binding];
  const read = uid => {
    const path = String(uid ?? '').split(':').slice(2).join(':');
    if (!path) return null;
    let node = globalThis.document.body;
    for (const index of path.split('-')) node = node?.children[Number(index)];
    return node ? Object.fromEntries(Object.entries(markers).map(([key, name]) => [key, node.getAttribute(name)])) : null;
  };
  for (const name of names) {
    globalThis.addEventListener(`anticaptcha:${name}`, ({ detail }) => {
      const { taskId, type, widgetUid, submitted, state, error } = detail ?? {};
      deliver(JSON.stringify({ name, taskId, type, widgetUid, submitted, state, error, dom: read(widgetUid) }));
    });
  }
}

const known = (value, parsed) => (value === null ? ABSENT : parsed ?? UNEXPECTED);

/** Атрибуты узла в момент события. null — узла по пути из widgetUid нет: сверять не с чем, это не совпадение. */
const markersOf = dom => dom && { type: known(dom.type, types.has(dom.type) ? dom.type : null),
  state: safeState(dom.state), cause: safeCause(dom.error), taskId: known(dom.task, parseTaskId(dom.task)) };

function parse(text) {
  const { name, taskId, type, widgetUid, submitted, state, error, dom } = JSON.parse(text);
  return { name, taskId: isTaskId(taskId) ? taskId : null, type: types.has(type) ? type : null,
    uid: String(widgetUid), submitted: typeof submitted === 'boolean' ? submitted : null,
    state: safeState(state), cause: safeCause(error), dom: markersOf(dom) };
}

/** Ставит слушатели во все фреймы и возвращает журнал: массив, который пополняется сам. */
export async function watchEvents(page) {
  const journal = [];
  const binding = `stand${randomUUID().replaceAll('-', '')}`;
  await page.exposeBinding(binding, (_source, text) => { journal.push(parse(text)); });
  await page.addInitScript(listen, { binding, names: ['solved', 'failed', 'status'], markers: MARKERS });
  return journal;
}

/** Тип виджета и его место в документе — то, из чего расширение строит widgetUid (CONTRACT §2.5). */
export async function placeOf(widget) {
  const { type, path } = await widget.evaluate((node, name) => {
    const indices = [];
    for (let at = node; at.parentElement && at !== at.ownerDocument.body; at = at.parentElement) {
      indices.unshift([...at.parentElement.children].indexOf(at));
    }
    return { type: node.getAttribute(name), path: indices.join('-') };
  }, DOM_ATTR.WIDGET);
  return { type: types.has(type) ? type : null, path: PATH.test(path) ? path : null };
}

const own = ({ type, path }) => event => type !== null && path !== null && event.type === type
  && event.uid.startsWith(`${type}:`) && pathOfUid(event.uid) === path;

/**
 * Чем журнал отличается от ожидания «по одному solved с submitted: false на каждую из этих задач и
 * больше ничего». solved — [{ taskId, place, mayMiss }]. place: null — виджет задачи сверить не с чем.
 * mayMiss — события может не быть: документ выгружен (SPEC §10) или задачу сменила следующая.
 * Записи status здесь не сверяются: их читает injectedTaskOf() (navigation.mjs).
 */
export function eventProblems(journal, solved) {
  const found = [];
  const expected = new Set(solved.map(({ taskId }) => taskId));
  for (const { taskId, place, mayMiss = false } of solved) {
    const events = journal.filter(event => event.name === 'solved' && event.taskId === taskId);
    if (events.length > 1 || (!events.length && !mayMiss)) found.push(`событий solved задачи ${taskId}: ${events.length}, ждали 1`);
    if (events.some(({ submitted }) => submitted !== false)) found.push(`submitted в solved задачи ${taskId} — не false`);
    if (place && !events.every(own(place))) found.push(`solved задачи ${taskId}: чужой тип или виджет`);
  }
  const count = (text, matches) => {
    const { length } = journal.filter(matches);
    if (length) found.push(`${text}: ${length}`);
  };
  count('событий solved о других задачах', ({ name, taskId }) => name === 'solved' && !expected.has(taskId));
  count('событий failed', ({ name }) => name === 'failed');
  return found;
}
