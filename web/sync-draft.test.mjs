import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

test('sync draft is not built until publication is approved', () => {
  assert.equal(existsSync(new URL('./dist/sync/index.html', import.meta.url)), false);
});

test('sync draft stays noindex and states the device and revocation limits', () => {
  const page=readFileSync(new URL('./src/pages/_sync-draft.astro',import.meta.url),'utf8');
  assert.match(page,/noindex/);
  assert.match(page,/DRAFT staging preview/);
  assert.match(page,/Set up sync/);
  assert.doesNotMatch(page,/WorkOS|AuthKit/);
  assert.match(page,/receives no vocabulary or encryption key/);
  assert.match(page,/cannot redirect reset notices without confirmation/);
  assert.match(page,/Confirm the match on both computers/);
  assert.match(page,/without a key from your devices or recovery code/);
  assert.match(page,/malicious server working with a removed device/);
  assert.doesNotMatch(page,/We cannot read your vocabulary\./);
});
