// Клиент WebDriver BiDi поверх встроенного WebSocket. В сообщениях — только метод и код ошибки
// протокола: текст ошибки браузера повторяет выражение, а в нём бывает ответ сервиса.
const CONNECT_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 20_000;
// ErrorCode, WebDriver BiDi §3.5: https://w3c.github.io/webdriver-bidi/#errors
const BI_DI_ERRORS = new Set([
  'invalid argument',
  'invalid selector',
  'invalid session id',
  'invalid web extension',
  'move target out of bounds',
  'no such alert',
  'no such client window',
  'no such network collector',
  'no such element',
  'no such frame',
  'no such handle',
  'no such history entry',
  'no such intercept',
  'no such network data',
  'no such node',
  'no such request',
  'no such screencast',
  'no such script',
  'no such storage partition',
  'no such user context',
  'no such web extension',
  'session not created',
  'unable to capture screen',
  'unable to close browser',
  'unable to set cookie',
  'unable to set file input',
  'unavailable network data',
  'underspecified storage partition',
  'unknown command',
  'unknown error',
  'unsupported operation',
]);
const UNKNOWN_ERROR = 'неизвестная ошибка';

/** Код приходит строкой (так отвечает Firefox) или полем code. */
function errorCode(error) {
  const code = typeof error === 'object' ? error?.code : error;
  return BI_DI_ERRORS.has(code) ? code : UNKNOWN_ERROR;
}

export async function connectBidi(endpoint, { commandTimeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  // package.json допускает Node 20, а там встроенного WebSocket нет.
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('BiDi: в этой версии Node нет WebSocket, нужна Node 22 или новее');
  }
  const socket = new WebSocket(`${endpoint}/session`);
  const pending = new Map();
  let lastId = 0;
  let sessionId;
  let closed = false;

  const rejectAll = why => {
    closed = true;
    for (const { method, reject } of pending.values()) reject(new Error(`BiDi ${method}: ${why}`));
  };

  socket.addEventListener('message', ({ data }) => {
    let frame = null;
    try { frame = JSON.parse(data); } catch { /* текст ошибки разбора цитирует кадр: не печатаем */ }
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
      rejectAll('ответ не разобран');
      socket.close();
      return;
    }
    const { id, type, result, error } = frame;
    const command = pending.get(id);
    if (!command) return; // событие или ответ, которого уже не ждут
    if (type === 'success') command.resolve(result);
    else command.reject(new Error(`BiDi ${command.method}: ${errorCode(error)}`));
  });
  socket.addEventListener('close', () => rejectAll('соединение закрыто'));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('BiDi: соединение не открылось вовремя'));
    }, CONNECT_TIMEOUT_MS);
    const settle = (action, value) => () => { clearTimeout(timer); action(value); };
    socket.addEventListener('open', settle(resolve), { once: true });
    socket.addEventListener('error', settle(reject, new Error('BiDi: соединение не открылось')), { once: true });
  });

  async function call(method, params = {}) {
    if (closed) throw new Error(`BiDi ${method}: соединение закрыто`);
    const id = ++lastId;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { method, resolve, reject });
        timer = setTimeout(() => reject(new Error(`BiDi ${method}: нет ответа`)), commandTimeoutMs);
        socket.send(JSON.stringify({ id, type: 'command', method, params: { ...(sessionId && { sessionId }), ...params } }));
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }

  const close = () => socket.close();
  try {
    ({ sessionId } = await call('session.new',
      { capabilities: { alwaysMatch: { browserName: 'firefox' }, firstMatch: [{}] } }));
  } catch (error) {
    close();
    throw error;
  }
  return { call, close };
}
