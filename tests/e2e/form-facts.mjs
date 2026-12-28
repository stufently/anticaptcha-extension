// Что браузер включил в отправку fixtures/formdata.html. Два независимых наблюдения: FormData, который
// собрала сама страница, и тело настоящего POST. В сообщения идут только имена из этого списка:
// незнакомое имя пришло со страницы и могло оказаться чем угодно, поэтому его лишь считаем.
import { TASK_TYPES, WIDGET_DEFAULT_FIELD } from '../../src/shared/constants.js';

const SENT = [WIDGET_DEFAULT_FIELD[TASK_TYPES.TURNSTILE], 'probe_hidden', 'probe_readonly', 'probe_in_legend'];
const HELD = ['probe_disabled', 'probe_in_fieldset', 'probe_legend'];

function nameProblems(names, where) {
  const seen = new Set(names);
  const known = new Set([...SENT, ...HELD]);
  const unknown = [...seen].filter(name => !known.has(name)).length;
  return [
    ...SENT.filter(name => !seen.has(name)).map(name => `${where}: нет ${name}`),
    ...HELD.filter(name => seen.has(name)).map(name => `${where}: лишнее ${name}`),
    ...(unknown ? [`${where}: незнакомых полей ${unknown}`] : []),
  ];
}

/** Факты, которые страница собрала в обработчике submit: имена и признаки, без значений. */
export const readFormFacts = result => result.evaluate(node => node.fixtureForm ?? null);

/** facts — из readFormFacts, bodyNames — имена полей в теле POST. Пусто — всё сошлось. */
export function formProblems(facts, bodyNames) {
  if (!facts) return ['страница не собрала FormData'];
  const found = [...nameProblems(facts.names, 'FormData'), ...nameProblems(bodyNames, 'тело POST')];
  if (facts.token !== true) found.push('FormData: токен не тот, что получил колбэк');
  if (facts.disagree !== 0) found.push('участие поля в отправке расходится с :disabled');
  return found;
}
