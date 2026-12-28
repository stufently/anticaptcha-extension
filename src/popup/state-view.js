import { IMAGE_FETCH, STATE, TASK_TYPES } from '../shared/constants.js';
import { DEFAULTS } from '../shared/config.js';
import { reasonText, t } from '../shared/i18n.js';

export function renderState(snapshot, config) {
  const rows = snapshot.tasks.filter(task => task.state !== STATE.ABANDONED)
    .map(({ taskId, tabId, frameId, widgetUid, type, state, error, attempts, deadlineAt }) =>
      ({ taskId, tabId, frameId, widgetUid, type, state, error: error && reasonText(error), attempts, deadlineAt }));
  const queued = rows.filter(row => row.state === STATE.QUEUED).length;
  const hints = [];
  if (!(config.hasKey ?? config.api_key?.trim())) hints.push(t('hint_no_key'));
  if (!config.api_base_url) hints.push(t('hint_no_url'));
  hints.push(t('hint_queue', config.max_wait_s ?? DEFAULTS.max_wait_s));
  for (const [type, reason] of [
    [TASK_TYPES.RECAPTCHA_V3, t('hint_recaptcha_v3')],
    [TASK_TYPES.YANDEX_SMARTCAPTCHA, t('hint_smartcaptcha')],
  ]) {
    const label = config.types?.[type] ? t('type_experimental') : t('type_disabled');
    hints.push(`${type} — ${label}. ${reason}`);
  }
  if (config.image_fetch === IMAGE_FETCH.OFF) hints.push(t('hint_image_fetch_off'));
  hints.push(t('hint_unsupported'));
  return { summary: t('summary', queued, rows.length), rows, hints };
}
