import { runtime, sendMessage, tabs } from '../shared/browser-shim.js';
import { LIMITS, MSG, POPUP_ID, SELECTORS, STATE, TIMING } from '../shared/constants.js';
import { reasonText, t, translatePage } from '../shared/i18n.js';
import { renderState } from './state-view.js';

const OUTCOME = {
  [STATE.QUEUED]: t('outcome_queued'), [STATE.SUBMITTED]: t('outcome_submitted'),
  [STATE.POLLING]: t('outcome_polling'), [STATE.TOKEN_READY]: t('outcome_token_ready'),
  [STATE.SOLVED]: t('outcome_solved'), [STATE.PAGE_PASSED]: t('outcome_page_passed'),
  [STATE.INJECTED]: t('outcome_injected'), [STATE.INJECTED_WITH_ERROR]: t('outcome_injected_with_error'),
  [STATE.FAILED]: t('outcome_failed'), [STATE.EXPIRED]: t('outcome_expired'),
  [STATE.UNKNOWN]: t('outcome_unknown'),
};

const status = document.querySelector(SELECTORS.STATUS);
const list = document.getElementById(POPUP_ID.TASKS);
const hints = document.getElementById(POPUP_ID.HINTS);
const refusal = document.getElementById(POPUP_ID.REFUSAL);
const manual = document.getElementById(POPUP_ID.MANUAL);
const toggle = document.getElementById(POPUP_ID.TOGGLE);
let tabId = null;
let hostName = '';
let blocked = null;
let toggling = false;
let generation = 0;
let timer = null;

translatePage(document);

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function addRow(node, text, cls) {
  const li = document.createElement('li');
  li.textContent = text;
  if (cls) li.className = cls;
  node.appendChild(li);
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function describe(task) {
  const where = task.frameId ? `${task.tabId}/${task.frameId}` : String(task.tabId);
  const parts = [task.type, OUTCOME[task.state] ?? task.state, t('row_tab', where)];
  if (task.taskId) parts.push(t('row_task', String(task.taskId).slice(0, LIMITS.TASK_ID_CHARS)));
  if (task.attempts > 1) parts.push(t('row_attempt', task.attempts));
  return parts.join(' · ');
}

async function refresh() {
  if (toggling) return;
  const op = ++generation;
  const result = await sendMessage(MSG.GET_STATE).catch(() => null);
  if (op !== generation) return;
  if (!result?.ok) {
    blocked = null;
    toggle.disabled = true;
    status.textContent = t('popup_state_unavailable');
    return;
  }
  const view = renderState(result.snapshot, result.config);
  status.textContent = result.config.api_base_url && result.config.hasKey
    ? view.summary
    : t('popup_not_configured');
  clear(list);
  for (const task of view.rows) {
    addRow(list, describe(task), task.error ? 'error' : null);
    if (task.error) addRow(list, task.error, 'detail');
  }
  if (!view.rows.length) addRow(list, t('popup_no_tasks'), 'detail');
  clear(hints);
  for (const hint of view.hints) addRow(hints, hint, 'hint');
  blocked = (result.config.host_blocklist ?? []).includes(hostName);
  toggle.disabled = !hostName;
  if (hostName) {
    toggle.textContent = blocked
      ? t('popup_enable_host', hostName) : t('popup_disable_host', hostName);
  }
}

async function init() {
  const manifest = runtime.getManifest();
  document.querySelector(SELECTORS.HEADING).textContent = `${manifest.name} ${manifest.version}`;
  const [tab] = await tabs.query({ active: true, currentWindow: true }).catch(() => []);
  tabId = tab?.id ?? null;
  hostName = hostOf(tab?.url ?? '');
  manual.hidden = !tabId;
  toggle.hidden = !hostName;
  await refresh();
  timer = setInterval(refresh, TIMING.POPUP_REFRESH_MS);
}

// Свой узел: status, список и подсказки каждую секунду переписывает refresh().
function showRefusal(text) {
  refusal.textContent = text;
  refusal.hidden = !text;
}

manual.addEventListener('click', () => {
  manual.disabled = true;
  manual.textContent = t('popup_sending');
  showRefusal('');
  sendMessage(MSG.SOLVE_REQUEST, { tabId })
    .then(result => showRefusal(result.ok ? '' : reasonText(result.error)))
    .catch(() => showRefusal(t('options_no_background'))) // молчание фона: result — undefined
    .finally(() => {
      manual.disabled = false;
      manual.textContent = t('popup_solve_now');
      refresh();
    });
});

toggle.addEventListener('click', async () => {
  if (toggle.disabled || blocked === null) return;
  toggling = true;
  generation += 1;
  toggle.disabled = true;
  showRefusal('');
  try {
    const result = await sendMessage(MSG.TOGGLE_HOST, { host: hostName, block: !blocked });
    if (!result?.ok) showRefusal(reasonText(result?.error) || t('options_save_failed'));
  } catch {
    showRefusal(t('options_no_background'));
  } finally {
    toggling = false;
    await refresh();
  }
});

document.getElementById(POPUP_ID.OPTIONS).addEventListener('click', () => runtime.openOptionsPage());
window.addEventListener('pagehide', () => clearInterval(timer));
init().catch(() => {
  status.textContent = t('popup_state_unavailable');
});
