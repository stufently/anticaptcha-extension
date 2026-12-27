import { runtime, sendMessage } from '../shared/browser-shim.js';
import { MSG } from '../shared/constants.js';

const status = document.querySelector('p');
document.querySelector('button').onclick = () => runtime.openOptionsPage();
sendMessage(MSG.GET_STATE).then(result => {
  if (!result.ok) throw new Error();
  if (!result.api_base_url) status.textContent = 'Конфиг не задан. Укажите адрес сервиса и ключ.';
  else if (!result.hasKey) status.textContent = 'Не задан ключ. Добавьте его в настройках.';
  else status.textContent = 'Настройки заданы. Решение капчи пока недоступно.';
}).catch(() => { status.textContent = 'Не удалось прочитать настройки.'; });
