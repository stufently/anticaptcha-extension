// Команды мосту в MAIN-мире и ожидание ответа на конкретную операцию (CONTRACT §2.6).
import { BRIDGE, BRIDGE_ERROR, TIMING } from '../shared/constants.js';

const CODES = new Set(Object.values(BRIDGE_ERROR));

// Канал делит с мостом сама страница: наружу проходит только код из списка, а не её текст.
function errorCode({ ok, error }) {
  if (error == null) return ok === true ? null : BRIDGE_ERROR.UNKNOWN;
  return CODES.has(error) ? error : BRIDGE_ERROR.UNKNOWN;
}

export function createBridgeClient(win) {
  const pending = new Map(); // номер операции → { action, uid, finish }
  let operation = 0;

  const send = (action, fields = {}) =>
    win.postMessage({ source: BRIDGE.SRC_CMD, action, ...fields }, win.location.origin);

  /** { ok, error, timeout, hasOpenDialog }. timeout — моста на странице нет или он не ответил. */
  function ask(action, fields = {}) {
    const op = operation += 1;
    return new Promise(resolve => {
      const finish = result => {
        clearTimeout(timer);
        if (pending.delete(op)) resolve({ timeout: false, ...result });
      };
      const timer = setTimeout(() => finish({ ok: false, error: null, timeout: true }), TIMING.BRIDGE_ACK_MS);
      pending.set(op, { action, uid: fields.uid ?? null, finish });
      send(action, { ...fields, op });
    });
  }

  // По uid запоздалый ответ не отличить от нужного, поэтому сверяем и номер операции.
  function settle(data) {
    const wait = pending.get(data.op);
    if (!wait || wait.action !== data.action || wait.uid !== (data.uid ?? null)) return;
    wait.finish({ ok: data.ok === true, error: errorCode(data), hasOpenDialog: data.probe?.hasOpenDialog === true });
  }

  return { send, ask, settle };
}
