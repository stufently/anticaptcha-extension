import { storage, tabs, webNavigation, windows } from '../shared/browser-shim.js';
import { MSG, PROTOCOL_VERSION, SPA_NAVIGATION_EVENTS } from '../shared/constants.js';
import { createApiClient } from './api-client.js';
import { getConfig } from './config.js';
import { createImageLoader } from './image-loader.js';
import { registerHandlers } from './messages.js';
import { createQueue } from './queue.js';
import { createTaskStore } from './task-store.js';
import { logEvent } from '../shared/log.js';

const sendToTab = (tabId, message, props) => tabs.sendMessage(tabId, message, props);

const log = data => logEvent(data, storage.local, getConfig);
const apiClient = createApiClient({ getConfig, log });
const queue = createQueue({
  apiClient, store: createTaskStore(storage.session), getConfig, sendToTab, log,
});

// Слушатели регистрируются синхронно: MV3 будит service worker сообщением и теряет
// подписки, поставленные после await.
registerHandlers({ queue, apiClient, loadImage: createImageLoader({ tabs, windows, getConfig }) });

tabs.onRemoved.addListener(tabId => {
  queue.abandonTab(tabId).catch(() => {});
});

// Новый документ во фрейме: задачи прежнего никому не нужны (SPEC §5.3). SPA-переходы и
// ответы без смены документа (204, скачивание) это событие не поднимают.
webNavigation.onCommitted.addListener(({ tabId, frameId, timeStamp }) => {
  queue.abandonFrame({ tabId, frameId, at: timeStamp }).catch(() => {});
});

// Документ загрузился: только это доказывает, что отправленная форма ушла (SPEC §7.5).
webNavigation.onCompleted.addListener(({ tabId, frameId }) => {
  queue.completeFrame({ tabId, frameId }).catch(() => {});
});

// SPA-навигация не перезагружает документ, поэтому пересканировать просим content.
const resync = ({ tabId, frameId = 0 }) => {
  sendToTab(tabId, { v: PROTOCOL_VERSION, type: MSG.RESYNC, payload: {} }, { frameId }).catch(() => {});
};
for (const name of SPA_NAVIGATION_EVENTS) webNavigation[name].addListener(resync);

queue.start()
  .then(() => log({ event: 'ready' }), () => log({ event: 'restore_failed' }))
  .catch(() => {}); // кольцо лога лежит в том же хранилище и тоже может не записаться
