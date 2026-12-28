// Отправка форм (SPEC §7.5). Факт отправки помнит сам узел формы, а не запись виджета: записи
// пересоздаются при каждом повторе решения, и форма ушла бы дважды.
import { ATTR_ON, BRIDGE, DOM_ATTR, SELECTORS, STATE, TIMING } from '../shared/constants.js';
import { controls, isSearchField, ownerForm } from './detectors.js';
import { formOf, fresh, imageField, isImage, loopKeyOf, settled } from './entry.js';

// Карточный фрейм или блок внутри формы — не её элемент, но стоп-признак тот же.
const takesPayment = form => Boolean(form.querySelector(SELECTORS.PAYMENT)) || controls(form, SELECTORS.PAYMENT).length > 0;
const submitButton = form => SELECTORS.SUBMIT.flatMap(selector => controls(form, selector))[0];

/** entries() — живые записи; onLeave(form) — отправку не отменили, документ должен смениться. */
export function createForms({ win, entries, onLeave }) {
  const ours = new WeakSet(); // отправляло расширение
  const theirs = new WeakSet(); // отправляла страница
  const sentAt = new Map(); // loopKey → { at, form }
  let sending = null; // { form, event } — наш requestSubmit() прямо сейчас

  const keyOf = entry => loopKeyOf(entry, win.location.href);

  // Все, чей ответ уходит с формой: поле текстовой капчи бывает в форме и без картинки.
  const entriesOf = form => entries()
    .filter(entry => (isImage(entry) ? ownerForm(imageField(entry)) : formOf(entry)) === form);

  // Та же капча недавно ушла с формой, и сейчас перед нами другой узел: форму перерисовали.
  function sentElsewhere(entry) {
    const last = sentAt.get(keyOf(entry));
    return Boolean(last) && Date.now() - last.at < TIMING.NAV_WAIT_MS && last.form.deref() !== formOf(entry);
  }

  /** Решать заново нельзя: шли бы по кругу «неверный код → та же капча». */
  function looped(entry) {
    // Код с картинки одноразовый, поэтому прежний узел формы круга не отменяет.
    const recent = Date.now() - sentAt.get(keyOf(entry))?.at < TIMING.NAV_WAIT_MS;
    return isImage(entry) ? recent : sentElsewhere(entry);
  }

  // Страница шлёт форму прямо из события поля: ответ уже вписан, а answer запишут, когда события
  // кончатся. До записи ответа field пуст, поэтому набранное человеком сюда не попадает.
  const filling = entry => isImage(entry) && entry.state === STATE.TOKEN_READY && Boolean(entry.field?.value);
  const delivered = entry => settled(entry) || Boolean(entry.token || entry.answer) || filling(entry);

  // taken ставим в том же тике, что и отправка: страница вправе сразу очистить поле. Отменённая отправка
  // тоже считается: данные AJAX-форма берёт сама (SPEC §7.5).
  function remember(form) {
    for (const entry of entriesOf(form)) {
      if (entry.state === STATE.TOKEN_READY || entry.state === STATE.INJECTED) entry.taken = true;
      if (delivered(entry)) sentAt.set(keyOf(entry), { at: Date.now(), form: new WeakRef(form) });
    }
  }

  function maySubmit(form, rules) {
    // Нет ответа от фона — не знаем, разрешён ли авто-сабмит: оставляем поле
    // заполненным, кнопку нажимает человек (SPEC §7.5 трактуем консервативно).
    if (!rules || rules.auto_submit === false) return false;
    if (ours.has(form) || theirs.has(form) || form.getAttribute(DOM_ATTR.SUBMITTED) === ATTR_ON) return false;
    const own = entriesOf(form);
    if (own.some(sentElsewhere) || !own.every(fresh) || takesPayment(form)) return false;
    // Текстовая капча (SPEC §9.5): нужна кнопка и ни одной поисковой строки.
    return !own.some(isImage)
      || (Boolean(submitButton(form)) && !controls(form, SELECTORS.TEXT_INPUT).some(isSearchField));
  }

  // true — форма действительно ушла: requestSubmit() шлёт submit синхронно, а при ошибке
  // валидации не шлёт вовсе. Отменить отправку страница успевает до возврата из вызова.
  function submit(form) {
    ours.add(form); // до вызова: обработчик страницы может вернуть управление нам же
    form.setAttribute(DOM_ATTR.SUBMITTED, ATTR_ON);
    const attempt = { form, event: null };
    let direct = false;
    sending = attempt;
    try {
      form.requestSubmit(submitButton(form));
    } catch {
      form.submit(); // события submit не даёт, отменить её нельзя
      direct = true;
    } finally {
      sending = null;
    }
    if (direct || attempt.event) remember(form);
    return direct || Boolean(attempt.event && !attempt.event.defaultPrevented);
  }

  function notePage(form) {
    theirs.add(form);
    remember(form);
  }

  function onSubmit(event) {
    const form = event.target;
    if (!(form instanceof win.HTMLFormElement)) return;
    if (sending?.form === form) {
      sending.event = event;
      return;
    }
    notePage(form);
    // Обработчики страницы ещё впереди: отменена ли отправка, видно только после них.
    win.setTimeout(() => { if (!event.defaultPrevented) onLeave(form); }, TIMING.SUBMIT_CONFIRM_MS);
  }

  // Прямой form.submit() события submit не даёт — о нём сообщает мост.
  function onDirectSubmit({ target }) {
    if (!(target instanceof win.HTMLFormElement)) return;
    notePage(target);
    onLeave(target);
  }

  win.addEventListener('submit', onSubmit, { capture: true });
  win.addEventListener(BRIDGE.FORM_SUBMIT, onDirectSubmit, { capture: true });

  return { entriesOf, looped, maySubmit, submit, forget: entry => sentAt.delete(keyOf(entry)) };
}
