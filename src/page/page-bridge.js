import { BRIDGE } from '../shared/constants.js';

window.addEventListener('message', event => {
  if (event.source !== window || event.origin !== location.origin) return;
  if (event.data?.source !== BRIDGE.SRC_CMD || event.data.action === BRIDGE.SOLVE) return;
  // Реестр и обработчики команд появятся в M3.
});
