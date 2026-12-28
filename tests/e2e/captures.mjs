// Счётчик вызовов tabs.captureVisibleTab в фоне. Функция остаётся настоящей. Попытка и полученный
// снимок считаются раздельно: Chrome вправе отказать, и тогда ушедшая картинка взята не со снимка.
//
// Обёртка живёт, пока жив JS-контекст service worker. После его перезапуска она исчезает, а объект
// Worker у Playwright остаётся прежним и о смене контекста не сообщает. Поэтому счёт не хранится
// отдельно от обёртки: на вопрос отвечает только тот контекст, в котором она стоит. Нет ответа,
// другое поколение или снятая обёртка — сбой стенда, а не ноль снимков.
import { randomUUID } from 'node:crypto';
import { readUntil } from './wait.mjs';

const READY_MS = 15_000;
const READ_MS = 5_000;
// Простой фона дольше 30 с Chrome считает поводом его остановить; вызов API срок сбрасывает.
const KEEPALIVE_MS = 20_000;

export class StandError extends Error {
  constructor(message) {
    super(`Сбой стенда: ${message}`);
    this.name = 'StandError';
  }
}

// Исполняется в service worker: снаружи функции ничего не видно. Повторный вызов безопасен: ответ на
// первый мог потеряться, а вторая обёртка поверх первой удвоила бы счёт.
function install({ generation, keepaliveMs }) {
  const { browser, chrome } = globalThis;
  const key = Symbol.for(generation);
  if (globalThis[key]) return globalThis[key]();
  const owners = [...new Set([browser?.tabs, chrome?.tabs])].filter(tabs => typeof tabs?.captureVisibleTab === 'function');
  if (!owners.length || !chrome.runtime?.onMessage) return false; // API ещё не подключён
  let attempts = 0;
  let taken = 0;
  const wrapped = owners.map(tabs => {
    const original = tabs.captureVisibleTab;
    const counted = (...args) => {
      attempts += 1;
      const result = Reflect.apply(original, tabs, args);
      Promise.resolve(result).then(shot => {
        if (typeof shot === 'string' && shot.startsWith('data:image/')) taken += 1;
      }, () => {});
      return result;
    };
    tabs.captureVisibleTab = counted;
    return () => tabs.captureVisibleTab === counted;
  });
  const intact = () => wrapped.every(check => check());
  globalThis[key] = intact;
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.standCaptures !== generation) return false;
    sendResponse({ generation, attempts, taken, intact: intact() });
    return false;
  });
  setInterval(() => { chrome.runtime.getPlatformInfo(); }, keepaliveMs);
  return intact();
}

/** Ставит счётчик и возвращает read(page) → { attempts, taken }, где page — страница расширения. */
export async function watchCaptures(worker, { readyMs = READY_MS, readMs = READ_MS } = {}) {
  const generation = randomUUID();
  const ready = await readUntil(() => worker.evaluate(install, { generation, keepaliveMs: KEEPALIVE_MS }), readyMs);
  if (!ready) throw new StandError('счётчик снимков вкладки не поставлен');
  return async page => {
    // Молчание бывает и временным: получателя сообщения ещё нет. Повтор поколения не меняет.
    const reply = await readUntil(() => page.evaluate(id => globalThis.chrome.runtime.sendMessage({ standCaptures: id }),
      generation), readMs);
    if (reply?.generation !== generation) throw new StandError('фон перезапускался, число снимков неизвестно');
    if (!reply.intact) throw new StandError('обёртку captureVisibleTab сняли, число снимков неизвестно');
    return { attempts: reply.attempts, taken: reply.taken };
  };
}
