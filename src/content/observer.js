import { TIMING } from '../shared/constants.js';
import { SITEKEY_ATTR, detectWidgets } from './detectors.js';

const WATCHED_ATTRIBUTES = [SITEKEY_ATTR, 'src'];

const uidSetKey = (profiles) => JSON.stringify(profiles.map(({ uid }) => uid).sort());

/**
 * Calls onDetected(profiles) when the set of widget uids changes; an empty first scan is silent.
 * `profiles` always holds the latest scan: after a re-render the uid is the same but the
 * container is a new element, so read it from here instead of caching it.
 */
export function startScan(doc, onDetected, { debounceMs = TIMING.SCAN_DEBOUNCE_MS } = {}) {
  let profiles = [];
  let timer = null;
  let stopped = false;

  function rescan() {
    if (stopped) return profiles;
    clearTimeout(timer);
    timer = null;
    const before = uidSetKey(profiles);
    profiles = detectWidgets(doc);
    if (uidSetKey(profiles) !== before) onDetected(profiles);
    return profiles;
  }

  // A pending scan is not postponed, otherwise a constantly mutating page would never be scanned.
  const observer = new doc.defaultView.MutationObserver(() => {
    timer ??= setTimeout(rescan, debounceMs);
  });
  observer.observe(doc.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: WATCHED_ATTRIBUTES,
  });

  function stop() {
    stopped = true;
    observer.disconnect();
    clearTimeout(timer);
    timer = null;
  }

  rescan();
  return { stop, rescan, get profiles() { return profiles; } };
}
