import { TASK_TYPES as T, WIDGET_DEFAULT_FIELD } from '../shared/constants.js';
import { widgetUid } from '../shared/uid.js';

export const SITEKEY_ATTR = 'data-sitekey';
const SOURCE = { ATTRIBUTE: 'attribute', RENDER: 'render', IFRAME: 'iframe', SCRIPT: 'script', CANVAS: 'canvas' };

// Page markers from SPEC §6, ordered by source priority: the first match for a container wins.
// The "render" source sits between attribute and iframe, but only page-bridge can observe it.
const MARKERS = [
  { type: T.RECAPTCHA_V2, source: SOURCE.ATTRIBUTE, selector: `.g-recaptcha[${SITEKEY_ATTR}]` },
  { type: T.HCAPTCHA, source: SOURCE.ATTRIBUTE, selector: `.h-captcha[${SITEKEY_ATTR}]` },
  { type: T.TURNSTILE, source: SOURCE.ATTRIBUTE, selector: `.cf-${T.TURNSTILE}[${SITEKEY_ATTR}]` },
  { type: T.RECAPTCHA_V2, source: SOURCE.IFRAME, selector: 'iframe[src*="google.com/recaptcha/api2/anchor"]' },
  { type: T.HCAPTCHA, source: SOURCE.IFRAME, selector: 'iframe[src*="hcaptcha.com/1/"]' },
  { type: T.TURNSTILE, source: SOURCE.IFRAME, selector: `iframe[src*="challenges.cloudflare.com/${T.TURNSTILE}"]` },
  { type: T.YANDEX_SMARTCAPTCHA, source: SOURCE.IFRAME, selector: 'iframe[src*="smartcaptcha.yandexcloud.net"]' },
  { type: T.RECAPTCHA_V3, source: SOURCE.SCRIPT, selector: 'script[src*="recaptcha/api.js"][src*="render="]' },
  { type: T.YANDEX_SMARTCAPTCHA, source: SOURCE.SCRIPT, selector: 'script[src*="smartcaptcha.yandexcloud.net/captcha.js"]' },
];

// Matched by name, never by id: providers append suffixes to the id.
const FIELD_SELECTOR = {
  [T.RECAPTCHA_V2]: `textarea[name="${WIDGET_DEFAULT_FIELD[T.RECAPTCHA_V2]}"]`,
  [T.HCAPTCHA]: `textarea[name="${WIDGET_DEFAULT_FIELD[T.HCAPTCHA]}"]`,
  [T.TURNSTILE]: `input[name^="${WIDGET_DEFAULT_FIELD[T.TURNSTILE]}"]`,
  // The name is site-specific. No match means fieldNames: [], leaving only the provider callback.
  [T.YANDEX_SMARTCAPTCHA]: 'input[name*="smart" i]',
};

const SITEKEY_PARAMS = ['k', 'sitekey', 'site_key', 'render', 'rk'];
const RENDER_MODES = new Set(['explicit', 'onload']); // ?render= values that are not a key
const RECAPTCHA_KEY = /^6L[\w-]{38}$/;
const DEFAULT_V3_ACTION = 'submit';

export { widgetUid };

const IMAGE_HINT = /captcha|verif|antibot|seccode/i;
const IMAGE_HINT_ATTRS = ['src', 'id', 'name', 'class', 'alt'];
const IMAGE_FIELD_HINTS = ['captcha', 'verify', 'answer', 'code']; // most specific first
const SEARCH_FIELD_NAMES = new Set(['q', 'query', 'search', 's']);
const IMAGE_SCOPE_DEPTH = 3; // ancestors searched when the image is outside any form

function normalizeSiteKey(raw) {
  const key = typeof raw === 'string' ? raw.trim() : '';
  return key && !/\s/.test(key) ? key : null;
}

export function siteKeyFromQuery(url) {
  if (typeof url !== 'string') return null;
  const [, ...query] = url.split('#')[0].split('?');
  const params = new URLSearchParams(query.join('?'));
  for (const name of SITEKEY_PARAMS) {
    const key = normalizeSiteKey(params.get(name));
    if (key && !(name === 'render' && RENDER_MODES.has(key))) return key;
  }
  return null;
}

// render(container, { sitekey }) or execute(sitekey, { action }). A bare string can also be
// a container id or a widget id, so it needs the key format or an action next to it.
export function siteKeyFromRenderArgs(args) {
  const list = Array.from(args ?? []);
  for (const arg of list) {
    const key = arg && typeof arg === 'object' ? normalizeSiteKey(arg.sitekey) : null;
    if (key) return key;
  }
  const key = normalizeSiteKey(list[0]);
  return key && (RECAPTCHA_KEY.test(key) || typeof list[1]?.action === 'string') ? key : null;
}

function ancestry(el) {
  const chain = [];
  const root = el.ownerDocument.documentElement;
  for (let node = el; node && node !== root; node = node.parentElement) chain.unshift(node);
  return chain;
}

// Elements outside <body> get an empty path: positions in <head> shift as scripts load.

function selectorFor(type, ...sources) {
  return MARKERS.filter((m) => m.type === type && sources.includes(m.source)).map((m) => m.selector).join(',');
}

function fieldsIn(root, type) {
  return root && FIELD_SELECTOR[type] ? [...root.querySelectorAll(FIELD_SELECTOR[type])] : [];
}

// The declared widget around the frame, else the closest ancestor that holds the response field
// and no other widget of this type, else the frame's own wrapper.
function frameContainer(frame, type) {
  const declared = selectorFor(type, SOURCE.ATTRIBUTE);
  const host = declared && frame.closest(declared);
  if (host) return host;
  const markers = selectorFor(type, SOURCE.ATTRIBUTE, SOURCE.IFRAME);
  let container = frame;
  for (let node = frame.parentElement; node && node !== frame.ownerDocument.body; node = node.parentElement) {
    if (node.querySelectorAll(markers).length > 1) break;
    if (container === frame) container = node;
    if (fieldsIn(node, type).length) return node;
  }
  return container;
}

// The reCAPTCHA badge frame lives away from its trigger. It belongs to a v3 script, or to an
// invisible widget declared on a button, and must not become a second widget with the same key.
function isDetachedFrame(widget, all) {
  return widget.source === SOURCE.IFRAME && all.some((other) => other.siteKey === widget.siteKey && (
    (widget.type === T.RECAPTCHA_V2 && other.type === T.RECAPTCHA_V3)
    || (other.type === widget.type && other.source === SOURCE.ATTRIBUTE
      && !other.container.querySelector(selectorFor(other.type, SOURCE.IFRAME)))
  ));
}

function collectWidgets(doc) {
  const found = [];
  for (const { type, source, selector } of MARKERS) {
    for (const el of doc.querySelectorAll(selector)) {
      const siteKey = source === SOURCE.ATTRIBUTE
        ? normalizeSiteKey(el.getAttribute(SITEKEY_ATTR)) : siteKeyFromQuery(el.getAttribute('src'));
      if (!siteKey) continue;
      const container = source === SOURCE.IFRAME ? frameContainer(el, type) : el;
      const known = found.some((w) => w.type === type
        && (w.container === container || (source === SOURCE.SCRIPT && w.siteKey === siteKey)));
      if (!known) found.push({ type, source, siteKey, container });
    }
  }
  return found.filter((widget) => !isDetachedFrame(widget, found));
}

// Outside the container a field is trusted only when both it and the widget are unambiguous.
function responseFields({ type, container }, widgets, doc) {
  const own = fieldsIn(container, type);
  if (own.length) return own;
  const all = fieldsIn(doc, type);
  return all.length === 1 && widgets.filter((w) => w.type === type).length <= 1 ? all : [];
}

function buildProfile({ type, siteKey, container, source }, fieldNames, uidKey, preSolved) {
  return {
    uid: widgetUid(type, uidKey, container),
    type,
    siteKey,
    action: type === T.RECAPTCHA_V3 ? DEFAULT_V3_ACTION : null,
    fieldNames,
    container,
    containerPath: ancestry(container).map((node) => node.localName).join('>'),
    source,
    explicit: source === SOURCE.ATTRIBUTE,
    preSolved,
  };
}

function isCaptchaInput(input) {
  const name = input.name.toLowerCase();
  return input.type === 'text' && !input.disabled && !input.readOnly
    && !SEARCH_FIELD_NAMES.has(name) && !input.closest('[role="search"]')
    && IMAGE_FIELD_HINTS.some((hint) => name.includes(hint));
}

const hintRank = (input) => IMAGE_FIELD_HINTS.findIndex((hint) => input.name.toLowerCase().includes(hint));

// Walks outwards from the image, up to its form, so each image gets the closest field.
function findImageField(image, accepts) {
  const { body } = image.ownerDocument;
  const form = image.closest('form');
  let node = image.parentElement;
  for (let depth = 0; node && node !== body && (form || depth < IMAGE_SCOPE_DEPTH); depth += 1) {
    const inputs = [...node.querySelectorAll('input')].filter((el) => isCaptchaInput(el) && accepts(el));
    if (inputs.length) return inputs.sort((a, b) => hintRank(a) - hintRank(b))[0];
    if (node === form) break;
    node = node.parentElement;
  }
  return null;
}

function looksLikeCaptcha(image) {
  return IMAGE_HINT_ATTRS.some((attr) => {
    const value = image.getAttribute(attr) ?? '';
    return !/^\s*data:/i.test(value) && IMAGE_HINT.test(value); // base64 can match by accident
  });
}

// The container is the picture itself; "canvas" is the source for both <img> and <canvas>.
export function detectImageCaptcha(doc) {
  const claimed = new Set(); // a "refresh" icon next to the picture must not become a second task
  const profiles = [];
  for (const image of doc.querySelectorAll('img, canvas')) {
    const field = looksLikeCaptcha(image) ? findImageField(image, (el) => el.value === '') : null;
    if (!field || claimed.has(field)) continue;
    claimed.add(field);
    const widget = { type: T.IMAGE_TEXT, siteKey: null, container: image, source: SOURCE.CANVAS };
    profiles.push(buildProfile(widget, [field.name], field.name, false));
  }
  return profiles;
}

export function detectWidgets(doc) {
  const widgets = collectWidgets(doc);
  const profiles = widgets.map((widget) => {
    const fields = responseFields(widget, widgets, doc);
    const names = [WIDGET_DEFAULT_FIELD[widget.type], ...fields.map((field) => field.name)];
    const preSolved = fields.some((field) => field.value.trim() !== '');
    return buildProfile(widget, [...new Set(names.filter(Boolean))], widget.siteKey, preSolved);
  });
  const { DOCUMENT_POSITION_FOLLOWING: FOLLOWING } = doc;
  return [...profiles, ...detectImageCaptcha(doc)].sort((a, b) => {
    if (a.container === b.container) return 0;
    return a.container.compareDocumentPosition(b.container) & FOLLOWING ? -1 : 1;
  });
}

// A widget only page-bridge can see: render(node, {sitekey}) leaves no data-sitekey and the
// provider creates the response field afterwards, so the profile comes from the intercepted
// call (SPEC §6: render is a detection source of its own). The uid stays the bridge's — it is
// the id both worlds use for inject/ack, and a mismatch would drop the token silently.
export function profileFromRender({ uid, type, siteKey, container }) {
  const fields = fieldsIn(container, type);
  const names = [WIDGET_DEFAULT_FIELD[type], ...fields.map((field) => field.name)];
  const preSolved = fields.some((field) => field.value.trim() !== '');
  const profile = buildProfile({ type, siteKey, container, source: SOURCE.RENDER },
    [...new Set(names.filter(Boolean))], siteKey, preSolved);
  return { ...profile, uid: uid || profile.uid, explicit: true };
}

export function findResponseField(profile, doc) {
  if (profile.type === T.IMAGE_TEXT) {
    return profile.container ? findImageField(profile.container, (el) => el.name === profile.fieldNames[0]) : null;
  }
  return responseFields(profile, collectWidgets(doc), doc)[0] ?? null;
}

// A script tag only proves the library was loaded (SPEC §6): such a profile may be queued
// only after page-bridge reports render/execute.
export function requiresRenderEvidence(profile) {
  return profile.source === SOURCE.SCRIPT;
}

export function toWireProfile(profile) {
  const wire = { ...profile };
  delete wire.container;
  return wire;
}
