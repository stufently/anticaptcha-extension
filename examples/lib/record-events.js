// Пишет события расширения в window.__anticaptchaEvents. Внедрять ДО навигации
// (init/preload script): первые события уходят сразу после загрузки документа,
// и слушатель, поставленный после goto, их пропустит.
(() => {
  // Страница может слать события с теми же именами: число записей и длина строк ограничены.
  const MAX_EVENTS = 50;
  const MAX_TEXT = 160; // столько же расширение оставляет в data-anticaptcha-error
  if (window.top !== window || window.__anticaptchaEvents) return;
  const events = [];
  window.__anticaptchaEvents = events;
  const text = value => (typeof value === 'string' ? value.slice(0, MAX_TEXT) : null);
  for (const name of ['anticaptcha:status', 'anticaptcha:solved', 'anticaptcha:failed']) {
    window.addEventListener(name, event => {
      if (events.length >= MAX_EVENTS) return;
      try {
        const { type, state, error, submitted } = event.detail;
        events.push({ name, type: text(type), state: text(state), error: text(error), submitted: submitted === true });
      } catch {
        events.push({ name, unreadable: true }); // detail из мира content-скрипта: так в Firefox у старых сборок
      }
    });
  }
})();
