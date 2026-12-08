import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanEntry } from '../scripts/source-guard.mjs';

test('permits ordinary source and environment templates', () => {
  assert.deepEqual(scanEntry('src/worker.ts', Buffer.from('export const ready = true;')), []);
  assert.deepEqual(scanEntry('.env.example', Buffer.from('DATABASE_URL=')), []);
});
test('blocks sensitive paths even when their contents look harmless', () => {
  for (const path of ['vendor-docs/a.md', 'admin/orders.csv', '.env.local', 'backup.sqlite', 'private.key']) {
    assert.ok(scanEntry(path, Buffer.from('placeholder')).length, path);
  }
});
test('blocks credential-shaped contents without returning the value', () => {
  const value = ['sk', 'live', 'A'.repeat(24)].join('_');
  const findings = scanEntry('src/config.ts', Buffer.from(value));
  assert.ok(findings.length);
  assert.ok(!JSON.stringify(findings).includes(value));
});
test('blocks unsupported binary content and symlinks', () => {
  assert.ok(scanEntry('asset.bin', Buffer.from([0, 1, 2])).length);
  assert.ok(scanEntry('link', Buffer.from('other'), '120000').length);
});
