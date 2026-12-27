import { storage, tabs, webNavigation } from '../shared/browser-shim.js';
import { MSG, PROTOCOL_VERSION } from '../shared/constants.js';
import { createApiClient } from './api-client.js';
import { getConfig } from './config.js';
import { registerHandlers } from './messages.js';
import { createQueue } from './queue.js';
import { createTaskStore } from './task-store.js';
import { logEvent } from '../shared/log.js';

const sendToTab = (tabId, message, props) => tabs.sendMessage(tabId, message, props);

const apiClient = createApiClient({ getConfig, log: logEvent });
const queue = createQueue({
  apiClient, store: createTaskStore(storage.session), getConfig, sendToTab, log: logEvent,
});

// Слушатели регистрируются синхронно: MV3 будит service worker сообщением и теряет
// подписки, поставленные после await.
registerHandlers({ queue, apiClient });

tabs.onRemoved.addListener(tabId => {
  queue.abandonTab(tabId).catch(() => {});
});

// SPA-навигация не перезагружает документ, поэтому пересканировать просим content.
const resync = ({ tabId, frameId = 0 }) => {
  sendToTab(tabId, { v: PROTOCOL_VERSION, type: MSG.RESYNC, payload: {} }, { frameId }).catch(() => {});
};
for (const name of ['onHistoryStateUpdated', 'onUrlFragmentUpdated']) {
  webNavigation?.[name]?.addListener(resync);
}

queue.start()
  .then(() => logEvent({ event: 'ready' }))
  .catch(() => console.error('Не удалось восстановить очередь задач'));
