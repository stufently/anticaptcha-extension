// Чистые части ветки Firefox: разбор лога web-ext, адрес фикстуры, вкладка из дерева BiDi, атрибуты.
import { ATTR_ON, DOM_ATTR, TASK_TYPES } from '../../src/shared/constants.js';
import { parseTaskId } from './ledger.mjs';
import { ABSENT, safeCause, safePageStatus, safeState, UNEXPECTED } from './safe.mjs';

// С --verbose web-ext ставит перед строкой свой модуль и уровень, а перед выводом браузера — поток.
const INSTALLED = /^(?:\[[^\]]+\]\[info\] )?Installed (.+) as a temporary add-on$/;
const LISTENING = /^(?:\[[^\]]+\]\[debug\] Firefox stderr: )?WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:(\d+))$/;
const VERSION = /^\d+(?:\.\d+){1,3}$/;
const MAX_PORT = 65_535;
const types = new Set(Object.values(TASK_TYPES));

const isPort = port => Number.isInteger(port) && port >= 1 && port <= MAX_PORT;

/** Строка лога → что она сообщает: { installed: папка }, { endpoint: адрес BiDi } или {}. */
export function parseLogLine(line) {
  const text = line.trim();
  const installed = INSTALLED.exec(text)?.[1];
  if (installed) return { installed };
  const [, endpoint, port] = LISTENING.exec(text) ?? [];
  return isPort(Number(port)) ? { endpoint } : {};
}

/** Правила host-resolver-rules у Firefox нет: имя подменяет /etc/hosts, а порт остаётся в адресе. */
export function fixtureUrl(host, port, page) {
  if (!isPort(port)) throw new Error('Порт фикстур не задан');
  return new URL(page, `http://${host}:${port}/`).href;
}

/** Вкладка, которой управляет стенд: верхний контекст с адресом, но не страница самого расширения. */
export function pickContext(tree) {
  const page = (tree?.contexts ?? []).find(({ parent, url }) => !parent && url && !url.startsWith('moz-extension:'));
  if (!page?.context) throw new Error('В Firefox нет вкладки, которой можно управлять');
  return page.context;
}

const checked = (value, allowed) => {
  if (value == null) return ABSENT;
  return allowed(value) ? value : UNEXPECTED;
};

/** raw — атрибуты html, виджета и формы как есть; наружу идут только слова контракта (safe.mjs). */
export function parseAttributes({ page = {}, widget = null, form = {} } = {}) {
  const flag = value => checked(value, text => text === ATTR_ON);
  return {
    page: {
      [DOM_ATTR.ROOT]: flag(page[DOM_ATTR.ROOT]),
      [DOM_ATTR.VERSION]: checked(page[DOM_ATTR.VERSION], text => VERSION.test(text)),
      [DOM_ATTR.STATUS]: safePageStatus(page[DOM_ATTR.STATUS]),
    },
    widget: widget && {
      [DOM_ATTR.WIDGET]: checked(widget[DOM_ATTR.WIDGET], text => types.has(text)),
      [DOM_ATTR.STATE]: safeState(widget[DOM_ATTR.STATE]),
      [DOM_ATTR.ERROR]: safeCause(widget[DOM_ATTR.ERROR]),
      [DOM_ATTR.TASK]: checked(widget[DOM_ATTR.TASK], text => parseTaskId(text) !== null),
    },
    form: { [DOM_ATTR.SUBMITTED]: flag(form?.[DOM_ATTR.SUBMITTED]) },
  };
}

/** Строки для вывода прогона: «узел имя=значение». */
export const describeAttributes = ({ page, widget, form }) => Object.entries({ html: page, widget, form })
  .flatMap(([node, attributes]) => Object.entries(attributes ?? {}).map(([name, value]) => `${node} ${name}=${value}`));
