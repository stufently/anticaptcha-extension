// Фон глазами popup. Страница расширения вправе спросить у него снимок очереди (CONTRACT §2.4),
// service worker — нет: сообщение самому себе не приходит. Открывать popup надо последним: вкладка со
// страницей перестаёт быть активной, а снимок вкладки и кадры есть только у активной.
import { LIMITS, MSG, POPUP_ID, PROTOCOL_VERSION, STATE } from '../../src/shared/constants.js';
import { reasonKey } from '../../src/shared/reasons.js';
import { StandError } from './captures.mjs';
import { samplePixels } from './raster.mjs';
import { safeState } from './safe.mjs';
import { readUntil } from './wait.mjs';

const REPLY_MS = 5_000;
const NO_REPLY = 'фон не ответил';
export const NO_TASK = 'задачи нет';

const askState = ({ message, id }) => globalThis.chrome.runtime.sendMessage(message)
  .then(answer => (answer?.ok ? { state: answer.snapshot.tasks.find(task => task.taskId === id)?.state ?? null } : null));

// Текст строки popup собирает из тех же ключей локали; наружу — только «есть ли такая строка».
// label — ключ строки с номером задачи, reason — ключ причины отказа: её popup пишет следующей строкой.
function hasRow({ list, type, outcome, label, id, reason }) {
  const { i18n } = globalThis.chrome;
  const wanted = [type, i18n.getMessage(outcome)];
  if (label) wanted.push(i18n.getMessage(label, [id]));
  const detail = reason && i18n.getMessage(reason);
  return [...globalThis.document.querySelectorAll(`#${list} > li`)].some(row => {
    const parts = row.textContent.split(' · ');
    if (!wanted.every(part => part && parts.includes(part))) return false;
    // Совпавший текст, скрытый стилями, человек не видит.
    const seen = node => node?.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    if (!seen(row)) return false;
    if (!reason) return true;
    const next = row.nextElementSibling;
    return Boolean(detail && seen(next) && next.textContent === detail);
  });
}

const OUTCOME_KEY = { [STATE.INJECTED]: 'outcome_injected', [STATE.PAGE_PASSED]: 'outcome_page_passed' };

export async function openPopup(context, extensionId, readCaptures) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  return {
    // Наружу — только состояние: рядом в ответе лежит адрес сервиса.
    async stateOf(taskId) {
      const reply = await readUntil(() => popup.evaluate(askState,
        { message: { v: PROTOCOL_VERSION, type: MSG.GET_STATE, payload: {} }, id: taskId }), REPLY_MS);
      if (!reply) return NO_REPLY;
      return reply.state === null ? NO_TASK : safeState(reply.state);
    },
    /** Видит ли человек в popup эту задачу с этим исходом. */
    shows: (taskId, type, state) => popup.evaluate(hasRow, { list: POPUP_ID.TASKS, type, outcome: OUTCOME_KEY[state],
      label: 'row_task', id: String(taskId).slice(0, LIMITS.TASK_ID_CHARS) }),
    /** Видит ли человек отказ по виджету и под ним причину cause (строку REASON). Номера у задачи может не быть. */
    showsFailure(type, cause) {
      const reason = reasonKey(cause);
      if (!reason) throw new StandError('причина не из словаря');
      return popup.evaluate(hasRow, { list: POPUP_ID.TASKS, type, outcome: 'outcome_failed', reason });
    },
    captures() {
      if (!readCaptures) throw new StandError('счётчик снимков не заказан: open(…, …, { captures: true })');
      return readCaptures(popup);
    },
    /** Цвета отправленной картинки в точках points. */
    async sample(base64, points) {
      const colors = await popup.evaluate(samplePixels, { base64, points }).catch(() => null);
      if (!colors) throw new StandError('отправленная картинка не декодируется');
      return colors;
    },
  };
}
