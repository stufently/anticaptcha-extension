import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePageUrl } from '../../src/shared/url.js';

test('strip query and hash unless explicitly enabled', () => {
  const page = 'https://example.com:8443/path';
  const href = page + '?backurl=private#fragment';
  assert.equal(normalizePageUrl(href), page);
  assert.equal(normalizePageUrl(href, true), href);
  assert.equal(normalizePageUrl(href, 'false'), page);
  for (const bad of [null, '', 'broken', 'file:///path', 'https://u:p@example.com']) {
    assert.equal(normalizePageUrl(bad, true), null);
  }
});
