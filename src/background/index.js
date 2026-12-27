import { getConfig } from './config.js';
import { registerHandlers } from './messages.js';
import { logEvent } from '../shared/log.js';

registerHandlers();
getConfig().then(() => logEvent({ event: 'ready' }))
  .catch(() => console.error('Не удалось инициализировать Anticaptcha'));
