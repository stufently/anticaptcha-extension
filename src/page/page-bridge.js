import { BRIDGE } from '../shared/constants.js';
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
  const reply = (action, uid, result) => send(BRIDGE.EVT_RESULT, { ...result, action, uid });

  // BRIDGE.SOLVE здесь нет намеренно: page_control по умолчанию выключен (SPEC §10).
  const commands = new Map([
    // Ответ — только EVT_WIDGET_SEEN: EVT_RESULT с этим uid content примет за итог inject.
    [BRIDGE.REGISTER, ({ uid }) => registry.replay(uid)],
    // action занято именем команды, поэтому действие v3 едет в v3Action.
    [BRIDGE.INJECT, ({ uid, token, containerPath, v3Action }) =>
      reply(BRIDGE.INJECT, uid, registry.inject(uid, token, { containerPath, action: v3Action }))],
    [CMD_RESET, ({ uid }) => reply(CMD_RESET, uid, registry.reset(uid))],
    [CMD_ENABLE_V3, () => registry.enableV3()],
    [BRIDGE.PROBE, () => {
      registry.replay();
      reply(BRIDGE.PROBE, null, { ok: true, probe: registry.probe() });
    }],
  ]);
  const needsUid = new Set([BRIDGE.REGISTER, BRIDGE.INJECT, CMD_RESET]);

  win.addEventListener('message', ({ source, origin: from, data }) => {
    if (source !== win || from !== origin || data?.source !== BRIDGE.SRC_CMD) return;
    if (needsUid.has(data.action) && typeof data.uid !== 'string') return;
    commands.get(data.action)?.(data);
  });

  registry.install();
  return registry;
}

if (typeof window !== 'undefined') startBridge(window);
