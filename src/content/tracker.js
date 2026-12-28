// Какая запись отвечает за найденный виджет (SPEC §5.3). uid — это путь по индексам, и вставка
// соседнего элемента его меняет, поэтому сначала сверяем сами узлы: иначе у одной капчи
// появились бы две записи и две платные задачи.
import { TASK_TYPES } from '../shared/constants.js';
import { sameWidget } from './candidates.js';
import { SOURCE } from './detectors.js';
import { createEntry, isImage } from './entry.js';

const ADDRESS_SUFFIX = '~';

export function createTracker() {
  const byAddress = new Map();
  const all = () => [...byAddress.values()];

  // Прежняя пара «картинка — поле» цела, а детектор предложил к одной её половине другую: у
  // картинки нашлось второе пустое поле, у поля — вторая картинка. Капча от этого не удвоилась.
  const intact = ({ profile }, { container, field }) => (profile.container === container
    ? profile.field !== field && profile.field.isConnected
    : profile.container.isConnected);

  const byNode = (entry, profile) => (isImage(entry)
    ? profile.type === TASK_TYPES.IMAGE_TEXT
      && (entry.profile.container === profile.container || entry.profile.field === profile.field)
    : sameWidget(entry.profile, profile));

  /** Профиль → запись или null. Одну запись могут занять два профиля: контейнер и бейдж v2. */
  function match(profiles) {
    const taken = new Set();
    const pairs = new Map(profiles.map(profile => [profile, null]));
    const claim = test => {
      for (const [profile, found] of pairs) {
        if (found) continue;
        const entry = all().find(item => test(item, profile));
        if (!entry) continue;
        taken.add(entry);
        pairs.set(profile, entry);
      }
    };
    claim((entry, profile) => entry.profile.container === profile.container && byNode(entry, profile));
    claim(byNode);
    // Разметку перерисовали на том же месте: узел новый, uid прежний.
    claim((entry, profile) => entry.uid === profile.uid && !taken.has(entry) && !entry.profile.container.isConnected);
    return pairs;
  }

  /** Профиль, который запись обязана принять, или null, если её собственный точнее. */
  function better(entry, profile) {
    if (isImage(entry)) return intact(entry, profile) ? null : profile;
    // Контейнер из render() — тот, что знает мост; детектор мог назвать обёртку iframe или бейдж.
    const keep = entry.profile.source === SOURCE.RENDER && entry.profile.container.isConnected;
    return keep && profile.source !== SOURCE.RENDER ? null : profile;
  }

  // Адрес занят задачей другого виджета, чей uid с тех пор сдвинулся.
  function freeAddress(uid) {
    let address = uid;
    for (let n = 1; byAddress.has(address); n += 1) address = `${uid}${ADDRESS_SUFFIX}${n}`;
    return address;
  }

  function add(profile) {
    const entry = createEntry(profile, freeAddress(profile.uid));
    byAddress.set(entry.address, entry);
    return entry;
  }

  return {
    all, match, better, add,
    get: address => byAddress.get(address),
    find: profile => match([profile]).get(profile),
    replace: entry => byAddress.set(entry.address, entry),
    remove: entry => byAddress.delete(entry.address),
    has: entry => byAddress.get(entry.address) === entry,
  };
}
