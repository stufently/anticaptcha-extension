import { TIMING } from '../shared/constants.js';
import { SITEKEY_ATTR, detectWidgets } from './detectors.js';

// disabled: форму часто держат в <fieldset disabled>, пока страница не загрузится, а поле в ней не берём.
const WATCHED_ATTRIBUTES = [SITEKEY_ATTR, 'src', 'disabled'];

const uidSetKey = (profiles) => JSON.stringify(profiles.map(({ uid }) => uid).sort());

/**
 * Calls onDetected(profiles) when the set of widget uids changes; an empty first scan is silent.
 * A re-render keeps the uid but replaces the container element, so scans with the same set go to
 * onRefreshed(profiles): elements cached from an earlier scan may already be detached.
 */
export function startScan(doc, onDetected, { debounceMs = TIMING.SCAN_DEBOUNCE_MS, onRefreshed = () => {} } = {}) {
  let profiles = [];
  let timer = null;
  let stopped = false;

  function rescan() {
    if (stopped) return profiles;
    clearTimeout(timer);
    timer = null;
    const before = uidSetKey(profiles);
    profiles = detectWidgets(doc);
    if (uidSetKey(profiles) === before) onRefreshed(profiles);
    else onDetected(profiles);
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
