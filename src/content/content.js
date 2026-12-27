import { runtime } from '../shared/browser-shim.js';
import { DOM_ATTR } from '../shared/constants.js';

const root = document.documentElement;
root.setAttribute(DOM_ATTR.ROOT, '1');
root.setAttribute(DOM_ATTR.VERSION, runtime.getManifest().version);
