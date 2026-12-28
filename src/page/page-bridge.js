import { BRIDGE } from '../shared/constants.js';
import { relayEvents } from './event-relay.js';
import { createRegistry } from './registry.js';

// Имена команд живут в BRIDGE (один источник истины для обоих миров); экспорты
// оставлены как имена протокола для тестов и читателей CONTRACT.md.
export const CMD_ENABLE_V3 = BRIDGE.ENABLE_V3;
export const CMD_RESET = BRIDGE.RESET;

export function startBridge(win) {
  const { origin } = win.location;

  function send(event, payload) {
    try {
      win.postMessage({ ...payload, source: BRIDGE.SRC_EVT, event }, origin);
    } catch {
      // Непрозрачный origin (sandbox-iframe): адресата для строгого targetOrigin нет.
    }
  }

  const registry = createRegistry({
    win, doc: win.document, onSeen: widget => send(BRIDGE.EVT_WIDGET_SEEN, widget),
  });
  // op — номер операции content'а: по uid запоздалый ответ не отличить от нужного.
  const reply = (action, { uid, op }, result) =>
    send(BRIDGE.EVT_RESULT, { ...result, action, uid, ...(op === undefined ? {} : { op }) });

  // BRIDGE.SOLVE здесь нет намеренно: page_control по умолчанию выключен (SPEC §10).
  const commands = new Map([
    // Ответ — только EVT_WIDGET_SEEN: EVT_RESULT с этим uid content примет за итог inject.
    [BRIDGE.REGISTER, ({ uid }) => registry.replay(uid)],
    // action занято именем команды, поэтому действие v3 едет в v3Action.
    [BRIDGE.INJECT, ({ uid, op, token, containerPath, v3Action }) =>
      reply(BRIDGE.INJECT, { uid, op }, registry.inject(uid, token, { containerPath, action: v3Action }))],
    [CMD_RESET, ({ uid, op }) => reply(CMD_RESET, { uid, op }, registry.reset(uid))],
    [CMD_ENABLE_V3, () => registry.enableV3()],
    [BRIDGE.PROBE, ({ op }) => {
      registry.replay();
      reply(BRIDGE.PROBE, { uid: null, op }, { ok: true, probe: registry.probe() });
    }],
  ]);
  const needsUid = new Set([BRIDGE.REGISTER, BRIDGE.INJECT, CMD_RESET]);

  win.addEventListener('message', ({ source, origin: from, data }) => {
    if (source !== win || from !== origin || data?.source !== BRIDGE.SRC_CMD) return;
    if (needsUid.has(data.action) && typeof data.uid !== 'string') return;
    commands.get(data.action)?.(data);
  });

  relayEvents(win);
  registry.install();
  return registry;
}

if (typeof window !== 'undefined') startBridge(window);
