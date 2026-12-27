import { STATE, TASK_TYPES } from '../shared/constants.js';
import { DEFAULTS } from '../shared/config.js';

export function renderState(snapshot, config) {
  const rows = snapshot.tasks.filter(task => task.state !== STATE.ABANDONED)
    .map(({ taskId, tabId, frameId, widgetUid, type, state, error, attempts, deadlineAt }) =>
      ({ taskId, tabId, frameId, widgetUid, type, state, error, attempts, deadlineAt }));
  const queued = rows.filter(row => row.state === STATE.QUEUED).length;
  const hints = [];
  if (!(config.hasKey ?? config.api_key?.trim())) hints.push('Укажите ключ API в настройках расширения.');
  if (!config.api_base_url) hints.push('Укажите адрес сервиса в настройках.');
  hints.push(`Задачи решаются по одной. Лимит ожидания — ${config.max_wait_s ?? DEFAULTS.max_wait_s} с с момента постановки в очередь.`);
  for (const [type, reason] of [
    [TASK_TYPES.RECAPTCHA_V3, 'Оценка зависит от сессии сервиса.'],
    [TASK_TYPES.YANDEX_SMARTCAPTCHA, 'Токен привязан к IP сервиса.'],
  ]) {
    const label = config.types?.[type] ? 'экспериментально' : 'выключено';
    hints.push(`${type} — ${label}. ${reason}`);
  }
  return { summary: `В очереди: ${queued}. Всего: ${rows.length}.`, rows, hints };
}
