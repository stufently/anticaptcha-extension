// Перехватчики стенда: запросы расширения к сервису, отправки формы, картинки. События — journal.mjs.
import { CALL, createLedger, failCall, isTaskId, settleCall } from './ledger.mjs';
import { syntheticToken } from './secrets.mjs';
import { sentImage } from './sent-image.mjs';

const FINAL = new Set(['solved', 'failed']);
const IN_PROGRESS = 'processing'; // docs/API.md
const NO_TASK_ID = 0; // настоящим номером быть не может
export const HOLD_PATH = '/stand-hold';

/** Заслонка: passed ждёт, пока её не откроют. */
function gate(opened) {
  let open;
  const passed = new Promise(resolve => { open = resolve; });
  if (opened) open();
  return { passed, open };
}

// Токены тестовых ключей одинаковы у всех задач, а виджет может выдать такой же сам. Поэтому браузер
// вместо токена получает значение стенда, привязанное к задаче: в поле оно могло прийти только из
// ответа на неё. null — ответ идёт как есть; пустой токен подменять нельзя, он сделал бы отказ успехом.
function withoutToken(reply) {
  const token = reply?.result?.token;
  if (typeof token !== 'string' || !token.trim()) return null;
  const id = isTaskId(reply.task_id) ? reply.task_id : NO_TASK_ID;
  return { ...reply, result: { token: syntheticToken(id) } };
}

/**
 * withhold: true — пока не вызван service.release(), готовое решение браузеру не отдаём: вместо него
 * приходит «ещё решается». Фаза опроса тогда длится сколько нужно сценарию, а не сервису. Удерживать
 * сам запрос нельзя: у расширения на него свой таймаут.
 */
export async function watchService(context, { serviceUrl, taskPath, withhold = false }) {
  const ledger = createLedger({ serviceUrl, taskPath });
  const rasters = new WeakMap();
  const { origin } = new URL(serviceUrl);
  let withheld = withhold;
  ledger.release = () => { withheld = false; };
  /** Отправленная картинка в base64: для разбора пикселей, в записи и сообщения не входит. */
  ledger.rasterOf = call => rasters.get(call) ?? null;

  await context.route(url => url.origin === origin, async route => {
    const request = route.request();
    const body = request.postDataBuffer();
    const image = body && sentImage(body);
    const call = ledger.open({ method: request.method(), url: request.url(),
      bodyBytes: body?.length ?? 0, image: image?.size ?? null });
    if (image) rasters.set(call, image.base64);
    let response;
    try {
      // Расширение запрещает редиректы; стенд, прошедший по ним сам, скрыл бы нарушение.
      response = await route.fetch({ maxRedirects: 0 });
    } catch (error) {
      failCall(call, error);
      await route.abort().catch(() => {});
      return;
    }
    const reply = await response.json().catch(() => undefined);
    settleCall(call, { status: response.status(), reply });
    const early = withheld && call.kind === CALL.READ && FINAL.has(reply?.status);
    const changed = early ? { task_id: reply.task_id, status: IN_PROGRESS } : withoutToken(reply);
    await route.fulfill(changed ? { status: call.status, json: changed } : { response }).catch(() => {});
  });
  return ledger;
}

// Событие load, а с ним и webNavigation.onCompleted, ждёт этот ресурс.
const holdLoad = html => html.replace('</body>', `<img src="${HOLD_PATH}" alt=""></body>`);

// Сабмит уходит настоящему серверу фикстур, а что получит браузер, решает сценарий:
//  — по умолчанию 204: документ остаётся, маркеры и поля можно прочитать. Навигации нет, поэтому
//    и page_passed быть не может (SPEC §7.5);
//  — navigate: страница результата как есть. Документ сменяется, доказать можно только то, что
//    переживает уход: тело POST, саму страницу результата и состояние задачи в фоне;
//  — navigate и hold: то же по шагам. До gates.commit.open() ответа нет, и документ прежний; до
//    gates.complete.open() новый документ на месте, но не загружен.
export async function watchSubmits(page, { host, port, navigate = false, hold = false }) {
  const submits = [];
  const gates = { commit: gate(!hold), complete: gate(!hold) };
  await page.route(url => url.hostname === host && url.pathname === '/submitted', async route => {
    const request = route.request();
    const submit = {
      at: Date.now(),
      topFrame: request.frame() === page.mainFrame(),
      fields: new URLSearchParams(request.postData() ?? ''),
      accepted: false,
    };
    submits.push(submit);
    try {
      // Адрес подменяем явно: route.fetch идёт из Node, мимо host-resolver-rules.
      const response = await route.fetch({ url: `http://127.0.0.1:${port}/submitted` });
      const html = await response.text();
      submit.accepted = html.includes('data-submitted="1"');
      await gates.commit.passed;
      if (!navigate) await route.fulfill({ status: 204 });
      else await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: hold ? holdLoad(html) : html });
    } catch {
      await route.abort().catch(() => {});
    }
  });
  if (hold) {
    await page.route(url => url.hostname === host && url.pathname === HOLD_PATH, async route => {
      await gates.complete.passed;
      await route.fulfill({ status: 204 }).catch(() => {});
    });
  }
  return { submits, gates };
}

/**
 * HTTP-коды картинок фикстур, раздельно: что загрузила страница и что скачал фон. Код привязан к
 * адресу: чужая картинка с нужным кодом путь байтов не подтверждает. Наблюдаем пассивно: перехват
 * изменил бы запрос, а одноразовый адрес отдаётся ровно один раз.
 */
export function watchImages(context, { host }) {
  const seen = [];
  context.on('response', response => {
    const { hostname, pathname } = new URL(response.url());
    if (hostname !== host || !/\.(png|svg)$/.test(pathname)) return;
    seen.push({ pathname, status: response.status(), background: Boolean(response.request().serviceWorker()) });
  });
  return pathname => {
    const own = seen.filter(image => image.pathname === pathname);
    const codes = background => own.filter(image => image.background === background).map(({ status }) => status);
    return { page: codes(false), background: codes(true), others: seen.length - own.length };
  };
}
