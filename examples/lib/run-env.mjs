// Входные переменные прогона. Адрес, ключ и эталонный токен изымаются из окружения при загрузке
// модуля, то есть до запуска любого дочернего процесса: браузеру и серверу фикстур они не нужны.
// Двойник — run_env.py. Модуль загружает redact.mjs, а через него и всё, что запускает процессы.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
// Токен, который выдаст заглушка: по нему сверяется поле ответа. С настоящим сервисом его нет.
export const TOKEN_ENV = 'AC_EXAMPLE_TOKEN';
export const SECRET_ENV = ['ANTICAPTCHA_URL', 'ANTICAPTCHA_KEY', TOKEN_ENV];

function take(name) {
  const value = process.env[name] ?? '';
  delete process.env[name];
  return value;
}

const [url, key, token] = SECRET_ENV.map(take);
export const service = { url, key };
export const expectedToken = token || null;

// Каталог с chrome/ и firefox/ вместо dist/: сборку могут пересобрать во время прогона.
export const DIST = process.env.AC_EXAMPLE_DIST || join(ROOT, 'dist');
// Показывать чужой текст ошибок целиком. По умолчанию из него берутся только коды.
export const DEBUG = process.env.AC_EXAMPLE_DEBUG === '1';
