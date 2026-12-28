// Что стенду можно показать. В сообщение об ошибке идут только слова машинного контракта, числа и
// категории: строка из DOM или ответа сервиса могла бы оказаться токеном, ключом или адресом с query.
import { DOM_ATTR, PAGE_STATUS, STATE } from '../../src/shared/constants.js';
import { reasonKey } from '../../src/shared/reasons.js';
import { parseTaskId } from './ledger.mjs';

export const ABSENT = 'нет';
export const UNEXPECTED = 'значение вне контракта';
const SERVICE_STATUS = new Set(['pending', 'processing', 'solved', 'failed']); // docs/API.md

const oneOf = allowed => value => {
  if (value == null) return ABSENT;
  return allowed(value) ? value : UNEXPECTED;
};
const states = new Set(Object.values(STATE));
const statuses = new Set(Object.values(PAGE_STATUS));

export const safeState = oneOf(value => states.has(value));
export const safePageStatus = oneOf(value => statuses.has(value));
export const safeServiceStatus = oneOf(value => SERVICE_STATUS.has(value));
export const safeCause = oneOf(value => reasonKey(value) !== null);

/** Состояние виджета одним чтением: атрибуты из одного момента, наружу — только слова контракта. */
export async function readWidget(widget) {
  const raw = await widget.evaluateAll(([node], names) => (node
    ? names.map(name => node.getAttribute(name)) : null), [DOM_ATTR.STATE, DOM_ATTR.ERROR, DOM_ATTR.TASK]);
  const [state, error, task] = raw ?? [];
  return { present: Boolean(raw), state: safeState(state), cause: safeCause(error), taskId: parseTaskId(task) };
}

const isBrowserObject = value => typeof value === 'object' && value !== null
  && ['evaluate', 'locator', 'frameLocator'].some(name => typeof value[name] === 'function');

/**
 * expect(locator).toHaveAttribute() и подобные печатают разметку узла со всеми атрибутами и кладут
 * снимок страницы в error-context.md. Поэтому узел и страницу проверкам не отдаём вовсе.
 */
export const guardExpect = expect => new Proxy(expect, {
  apply(target, self, args) {
    if (isBrowserObject(args[0])) throw new Error('Стенд: expect() получил узел или страницу. Прочитайте значение сами');
    return Reflect.apply(target, self, args);
  },
});
