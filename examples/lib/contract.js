// Снимок DOM-контракта (docs/SPEC.md §10) и вердикт по нему. Выполняется на странице, общий для
// Node и Python: харнесс вызывает (<этот файл>)("<режим>", <токен или null>) и получает JSON-строку.
//
// Предусловие: на странице ровно один виджет, и это Turnstile (fixtures/turnstile.html). На другой
// фикстуре порядок событий и поле ответа иные, поэтому вердикт там — unsupported-fixture, а не failed.
((mode, expectedToken) => {
  // Счётчик из load-check отвечает 401, и расширение обязано показать именно эту причину.
  const PROBE_ERROR = 'Проверьте ключ API в настройках.';
  const PROBE_EVENTS = 'status,status,status,failed'; // detected, queued, failed
  const FILLED = ['injected', 'solved'];
  const SUPPORTED_TYPE = 'turnstile';
  // Копия WIDGET_DEFAULT_FIELD из src/shared/constants.js: на странице его не импортировать.
  // Типов без имени поля (в том числе image_text) здесь нет. Имена — префиксы: если виджетов
  // несколько, страница добавляет к имени поля суффикс.
  const RESPONSE_FIELD = {
    turnstile: 'cf-turnstile-response',
    hcaptcha: 'h-captcha-response',
    recaptcha_v2: 'g-recaptcha-response',
  };
  const root = document.documentElement;

  // Сами значения наружу не отдаём: токен не должен попасть в лог.
  function answer(node, type) {
    // null — поле не проверяется: у этого типа нет известного имени поля.
    if (!Object.hasOwn(RESPONSE_FIELD, type)) return { filled: null, tokenMatches: null, valueLength: null };
    const values = [...node.querySelectorAll('input,textarea')]
      .filter(field => field.name.startsWith(RESPONSE_FIELD[type])).map(field => field.value);
    const every = test => values.length > 0 && values.every(test);
    // Токен настоящего сервиса заранее неизвестен: tokenMatches: null значит «не сверялся».
    const tokenMatches = expectedToken === null ? null : every(value => value === expectedToken);
    return {
      filled: tokenMatches ?? every(value => value.trim() !== ''),
      tokenMatches,
      valueLength: Math.max(0, ...values.map(value => value.length)),
    };
  }

  const widgets = [...document.querySelectorAll('[data-anticaptcha-widget]')].map(node => {
    const type = node.getAttribute('data-anticaptcha-widget');
    return {
      type,
      state: node.getAttribute('data-anticaptcha-state'),
      error: node.getAttribute('data-anticaptcha-error'),
      hasTask: node.hasAttribute('data-anticaptcha-task'),
      ...answer(node, type),
    };
  });
  const snapshot = {
    installed: root.getAttribute('data-anticaptcha') === '1',
    version: root.getAttribute('data-anticaptcha-version'),
    status: root.getAttribute('data-anticaptcha-status'),
    widgets,
    // null — слушатель событий не поставлен (examples/lib/record-events.js).
    events: window.__anticaptchaEvents ?? null,
  };

  // Отказ по 401 возможен, только если фон прочитал вшитые адрес и ключ. Что запрос был один и с
  // этим ключом, проверяет харнесс по счётчику. Сверяем имена событий, а не detail: в Firefox
  // страница не может его прочитать.
  function loadCheck([widget]) {
    if (snapshot.status !== 'failed') return 'pending';
    const order = snapshot.events?.map(event => event.name.split(':')[1]).join();
    const refused = order === PROBE_EVENTS
      && widget.state === 'failed' && widget.error === PROBE_ERROR && !widget.hasTask;
    return refused ? 'ok' : 'failed';
  }

  function solve([widget]) {
    if (snapshot.status === 'failed') return 'failed';
    if (snapshot.status !== 'solved') return 'pending';
    // Статус страницы бывает solved и при ошибке инъекции, поэтому смотрим на виджет.
    if (!FILLED.includes(widget.state) || widget.filled !== true || widget.error) return 'failed';
    // anticaptcha:solved приходит позже статуса, после submit_delay_ms.
    const announced = snapshot.events?.some(event => event.name === 'anticaptcha:solved');
    return announced ? 'ok' : 'pending';
  }

  let verdict = 'pending';
  if (snapshot.installed && widgets.length) {
    if (widgets.length !== 1 || widgets[0].type !== SUPPORTED_TYPE) verdict = 'unsupported-fixture';
    else verdict = mode === 'load-check' ? loadCheck(widgets) : solve(widgets);
  }
  const error = widgets.find(widget => widget.error)?.error ?? null;
  return JSON.stringify({ verdict, error, ...snapshot });
})
