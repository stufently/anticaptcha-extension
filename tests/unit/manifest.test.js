import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { iconScanlines, SIZES } from '../../tools/icons.mjs';

const read = name => readFileSync(new URL(`../../src/${name}`, import.meta.url));
const manifest = JSON.parse(read('manifest.common.json'));

// Каждое право объяснено в docs/STORE.md. Новое право — осознанная правка и здесь, и там.
test('манифест: минимальные права, ресурсы странице не открыты', () => {
  assert.deepEqual(manifest.permissions, ['storage', 'webNavigation']);
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.equal(manifest.web_accessible_resources, undefined);
});

// MDN, browser_specific_settings → gecko.data_collection_permissions.required.
// Точное сравнение исключает none, дубли и дополнительные категории.
test('манифест Firefox: минимальная версия и обязательные категории Mozilla', () => {
  const { gecko } = JSON.parse(read('manifest.firefox.json')).browser_specific_settings;
  assert.equal(gecko.strict_min_version, '142.0');
  assert.deepEqual(gecko.data_collection_permissions,
    { required: ['authenticationInfo', 'browsingActivity', 'websiteActivity', 'websiteContent'] });
});

// Пиксели, а не байты файла: сжатие zlib у версий Node разное.
test('иконки в git совпадают с выводом tools/icons.mjs', () => {
  assert.deepEqual(manifest.icons, Object.fromEntries(SIZES.map(size => [size, `icons/${size}.png`])));
  for (const size of SIZES) {
    const png = read(manifest.icons[size]);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [size, size]);
    const length = png.readUInt32BE(33); // после подписи (8) и IHDR (25) идёт единственный IDAT
    assert.equal(png.toString('latin1', 37, 41), 'IDAT');
    assert.ok(inflateSync(png.subarray(41, 41 + length)).equals(iconScanlines(size)), `${size}.png`);
  }
});
