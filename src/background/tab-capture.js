// Снимок вкладки для image_text (SPEC §9.2). Снимки идут по одному и не чаще лимита Chrome, а
// геометрия сверяется после каждого: иначе в сервис уехал бы кусок чужой страницы.
import { IMAGE, LIMITS, MSG, PROTOCOL_VERSION, TIMING } from '../shared/constants.js';
import { sameGeometry } from '../shared/image-plan.js';
import { REASON } from '../shared/reasons.js';

export const CAPTURE_ERROR = {
  TAB: REASON.CAPTURE_TAB, FRAME: REASON.CAPTURE_FRAME, CAPTURE: REASON.CAPTURE_FAILED,
  LIMIT: REASON.CAPTURE_LIMIT, MOVED: REASON.CAPTURE_MOVED, COVERED: REASON.CAPTURE_COVERED,
};

// Лимит временный, любая другая ошибка — нет. Отдельного кода у неё нет, только текст.
const RATE_LIMITED = /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/;
const NO_WINDOW = -1; // windows.WINDOW_ID_NONE: фокус ушёл из браузера, вкладка на экране прежняя

/** fail(message) → ошибка с причиной для пользователя. windows нет в Firefox для Android. */
export function createTabCapture({ tabs, windows, fail }) {
  let line = Promise.resolve();
  let lastShotAt = -Infinity;

  // Снимается активная вкладка окна, а не та, что просила: сверяем до и после.
  async function activeTab(id, before) {
    const tab = await tabs.get(id);
    if (!tab.active || (before && (tab.windowId !== before.windowId || tab.url !== before.url))) {
      throw fail(CAPTURE_ERROR.TAB);
    }
    return tab;
  }

  // Две сверки не видят переключения туда и обратно между ними, а событие видит.
  function guard(tab) {
    let lost = false;
    const onActivated = ({ tabId, windowId }) => { if (windowId === tab.windowId && tabId !== tab.id) lost = true; };
    const onFocusChanged = windowId => { if (windowId !== NO_WINDOW && windowId !== tab.windowId) lost = true; };
    tabs.onActivated.addListener(onActivated);
    windows?.onFocusChanged.addListener(onFocusChanged);
    return {
      check() { if (lost) throw fail(CAPTURE_ERROR.TAB); },
      stop() {
        tabs.onActivated.removeListener(onActivated);
        windows?.onFocusChanged.removeListener(onFocusChanged);
      },
    };
  }

  async function pace() {
    const wait = lastShotAt + TIMING.CAPTURE_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  }

  // Возвращает data-URL или null, если снимок упёрся в лимит частоты. До самого вызова снимка
  // здесь нет ни одного await: сверка активности остаётся последним, что было перед ним.
  async function shoot(windowId) {
    lastShotAt = Date.now();
    try {
      return await tabs.captureVisibleTab(windowId, { format: IMAGE.CAPTURE_FORMAT });
    } catch (error) {
      if (RATE_LIMITED.test(error?.message)) return null;
      throw fail(CAPTURE_ERROR.CAPTURE);
    }
  }

  // Открытый alert() держит страницу и ответ, а в очереди за нами стоят другие вкладки.
  function measure({ id, frameId, widgetUid, generation }) {
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, TIMING.MEASURE_TIMEOUT_MS, null); });
    const reply = tabs.sendMessage(id, { v: PROTOCOL_VERSION, type: MSG.MEASURE_IMAGE,
      payload: { widgetUid, generation } }, { frameId }).catch(() => null);
    return Promise.race([reply, timeout]).finally(() => clearTimeout(timer));
  }

  async function frames(source, tab, home, watch) {
    let expected = source;
    let limited = false;
    for (let shots = 0; shots < LIMITS.CAPTURE_ATTEMPTS; shots += 1) {
      await pace();
      await activeTab(tab.id, home);
      watch.check();
      const dataUrl = await shoot(home.windowId);
      await activeTab(tab.id, home);
      const actual = await measure(tab);
      watch.check();
      if (!actual?.ok) throw fail(CAPTURE_ERROR.MOVED);
      if (actual.covered) throw fail(CAPTURE_ERROR.COVERED);
      limited = dataUrl === null;
      if (!limited && sameGeometry(expected, actual)) return { dataUrl, area: actual };
      expected = actual; // следующий снимок — уже с новыми координатами
    }
    throw fail(limited ? CAPTURE_ERROR.LIMIT : CAPTURE_ERROR.MOVED);
  }

  async function attempt(source, tab) {
    if (source.covered) throw fail(CAPTURE_ERROR.COVERED);
    const home = await activeTab(tab.id);
    const watch = guard({ id: tab.id, windowId: home.windowId });
    try {
      return await frames(source, tab, home, watch);
    } finally {
      watch.stop();
    }
  }

  /** source — { rect, dpr, covered }, tab — { id, frameId, widgetUid } → { dataUrl, area }. */
  return function capture(source, tab) {
    if (tab.frameId) return Promise.reject(fail(CAPTURE_ERROR.FRAME));
    const result = line.then(() => attempt(source, tab));
    line = result.catch(() => {});
    return result;
  };
}
