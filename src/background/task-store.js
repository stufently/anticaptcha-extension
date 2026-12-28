import { STORAGE_KEYS } from '../shared/constants.js';
import { normalizePageUrl } from '../shared/url.js';

const KEY = STORAGE_KEYS.TASKS;

function serialize({ tasks }) {
  const byTab = {}, byId = {};
  const records = tasks.map((task, index) => {
    const { taskId, tabId, frameId, widgetUid, generation, type, state, attempts, error,
      createdAt, deadlineAt, nextAt, pollStarted, interval, retries, quotaRetry,
      posting, receivedAt, answeredAt, leftAt, committedAt, superseded, loadedAt, replaced, loopKey, host, tabHost,
      manual, inputData } = task;
    (byTab[tabId] ??= []).push(index);
    if (taskId != null) byId[taskId] = { tabId, frameId, widgetUid };
    const record = { taskId, tabId, frameId, widgetUid, generation, type, state, attempts, error,
      createdAt, deadlineAt, nextAt, pollStarted, interval, retries, quotaRetry,
      posting, receivedAt, answeredAt, leftAt, committedAt, superseded, loadedAt, replaced, loopKey, host, tabHost, manual,
      hasToken: Boolean(task.hasToken || task.token) };
    // Не сохраняем изображения, query, фрагмент и произвольные поля.
    if (inputData?.site_key) {
      const { site_key, page_url, render_mode, action } = inputData;
      record.inputData = { site_key, page_url: normalizePageUrl(page_url), render_mode, action };
      // Запись проходит здесь дважды: при load() адрес уже урезан, и признак берём из неё самой.
      record.urlCut = Boolean(task.urlCut) || record.inputData.page_url !== page_url;
    }
    return record;
  });
  return { tasks: records, byTab, byId };
}

export function createTaskStore(session) {
  let pending = Promise.resolve();
  function write(operation) {
    pending = pending.catch(() => {}).then(operation);
    return pending;
  }
  return {
    // Снимок берём, когда до записи дошла очередь: снятый при вызове вернул бы уже удалённые задачи.
    save(getSnapshot) {
      return write(() => session.set({ [KEY]: serialize(getSnapshot()) }));
    },
    async load() {
      await pending;
      const data = await session.get(KEY);
      return data[KEY] ? serialize(data[KEY]) : null;
    },
    clear: () => write(() => session.remove(KEY)),
  };
}
