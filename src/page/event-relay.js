// События SPEC §10 от имени страницы. content передаёт строку JSON, объект detail создаётся
// здесь, в MAIN-мире: иначе в Firefox страница получает «Permission denied» на любом поле.
import { BRIDGE, EVENT_NAMES } from '../shared/constants.js';

const COMMON = ['type', 'siteKey', 'taskId', 'widgetUid'];
// Белый список полей: лишнего наружу не выпускаем, даже если content его пришлёт.
const FIELDS = {
  [EVENT_NAMES.STATUS]: [...COMMON, 'state', 'error'],
  [EVENT_NAMES.SOLVED]: [...COMMON, 'submitted'],
  [EVENT_NAMES.FAILED]: [...COMMON, 'error'],
};

export function relayEvents(win) {
  const { CustomEvent } = win; // страница могла бы подменить его позже
  win.addEventListener(BRIDGE.ANNOUNCE, event => {
    let message;
    try {
      message = JSON.parse(event.detail);
    } catch {
      return; // такое событие могла прислать только сама страница
    }
    const { name, detail } = message ?? {};
    if (!Object.hasOwn(FIELDS, name) || !detail) return;
    const fields = Object.fromEntries(FIELDS[name].map(key => [key, detail[key] ?? null]));
    win.dispatchEvent(new CustomEvent(name, { detail: fields }));
  });
}
