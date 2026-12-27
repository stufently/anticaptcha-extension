import { runtime } from '../shared/browser-shim.js';
import { MSG, PROTOCOL_VERSION } from '../shared/constants.js';
import { validateConfig } from '../shared/config.js';
import { getConfig, setConfig } from './config.js';

async function summary() {
  const { errors, value } = validateConfig(await getConfig());
  return { ok: true, errors, api_base_url: value.api_base_url, hasKey: !!value.api_key };
}

export function registerHandlers() {
  runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.v !== PROTOCOL_VERSION || sender.id !== runtime.id) return false;
    const options = sender.url === runtime.getURL('options.html');
    const popup = sender.url === runtime.getURL('popup.html');
    let result;
    if (options && message.type === MSG.SET_CONFIG) {
      result = setConfig(message.payload);
    } else if ((options && message.type === MSG.GET_CONFIG) || (popup && message.type === MSG.GET_STATE)) {
      result = summary();
    } else {
      return false;
    }
    result.then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  });
}
