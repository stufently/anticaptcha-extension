import { runtime, sendMessage, tabs } from '../shared/browser-shim.js';
import { MSG, STATE } from '../shared/constants.js';
import { renderState } from './state-view.js';

const REFRESH_MS = 1000;
const OUTCOME = {
  [STATE.SOLVED]: 'решено', [STATE.PAGE_PASSED]: 'страница приняла', [STATE.INJECTED]: 'токен введён',
  [STATE.INJECTED_WITH_ERROR]: 'введено с ошибкой', [STATE.FAILED]: 'ошибка', [STATE.EXPIRED]: 'истёк',
  [STATE.UNKNOWN]: 'неизвестно',
};

const status = document.querySelector('[role="status"]');
const list = document.getElementById('tasks');
const hints = document.getElementById('hints');
const manual = document.getElementById('solve-now');
const toggle = document.getElementById('toggle-host');
let tabId = null;
let hostName = '';
let blocked = [];
let timer = null;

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

async function refresh() {
  const result = await sendMessage(MSG.GET_STATE).catch(() => null);
  if (!result?.ok) {
    status.textContent = 'Не удалось прочитать состояние расширения.';
    return;
  }
  const view = renderState(result.snapshot, result.config);
  status.textContent = result.config.api_base_url && result.config.hasKey
    ? view.summary
    : 'Конфиг не задан: укажите адрес сервиса и ключ API.';
  clear(list);
  for (const task of view.rows) {
    const where = task.frameId ? `${task.tabId}/${task.frameId}` : String(task.tabId);
    addRow(list, `${task.type} · ${OUTCOME[task.state] ?? task.state} · вкладка ${where}`
      + `${task.taskId ? ` · задача ${String(task.taskId).slice(0, 8)}…` : ''}`
      + `${task.attempts > 1 ? ` · попытка ${task.attempts}` : ''}`, task.error ? 'error' : null);
    if (task.error) addRow(list, task.error, 'detail');
  }
  if (!view.rows.length) addRow(list, 'Задач нет.', 'detail');
  clear(hints);
  for (const hint of view.hints) addRow(hints, hint, 'hint');
  blocked = result.config.host_blocklist ?? [];
  if (hostName) toggle.textContent = `Выключить на ${hostName}`;
}

async function init() {
  const manifest = runtime.getManifest();
  document.querySelector('h1').textContent = `${manifest.name} ${manifest.version}`;
  const [tab] = await tabs.query({ active: true, currentWindow: true }).catch(() => []);
  tabId = tab?.id ?? null;
  hostName = hostOf(tab?.url ?? '');
  manual.hidden = !tabId;
  toggle.hidden = !hostName;
  await refresh();
  timer = setInterval(refresh, REFRESH_MS);
}

manual.addEventListener('click', () => {
  manual.disabled = true;
  manual.textContent = 'Отправляем…';
  sendMessage(MSG.SOLVE_REQUEST, { tabId })
    .catch(() => {})
    .finally(() => {
      manual.disabled = false;
      manual.textContent = 'Решить сейчас';
      refresh();
    });
});

toggle.addEventListener('click', () => {
  toggle.disabled = true;
  sendMessage(MSG.TOGGLE_HOST, { host: hostName, block: !blocked.includes(hostName) })
    .catch(() => {})
    .finally(() => {
      toggle.disabled = false;
      refresh();
    });
});

document.getElementById('options').addEventListener('click', () => runtime.openOptionsPage());
window.addEventListener('pagehide', () => clearInterval(timer));
init().catch(() => {
  status.textContent = 'Не удалось прочитать состояние расширения.';
});
