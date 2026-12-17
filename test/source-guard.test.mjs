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
test('accepts recognized storefront images but rejects malformed image payloads', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0]);
  assert.deepEqual(scanEntry('assets/photo.jpg', jpeg), []);
  assert.deepEqual(scanEntry('assets/photo.png', png), []);
  assert.ok(scanEntry('assets/photo.jpg', Buffer.from([0x00, 0x01])).length);
  assert.ok(scanEntry('assets/photo.png', Buffer.from('not an image')).length > 0);
  assert.ok(scanEntry('vendor-docs/photo.jpg', jpeg).includes('restricted path'));
});

test('blocks unsupported binary content and symlinks', () => {
  assert.ok(scanEntry('asset.bin', Buffer.from([0, 1, 2])).length);
  assert.ok(scanEntry('link', Buffer.from('other'), '120000').length);
});

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const script = fileURLToPath(new URL('../scripts/source-guard.mjs', import.meta.url));
test('audit reports category counts without paths or values and fails closed', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'source-guard-'));
  const git = (...args) => execFileSync('git', args, {cwd, stdio:'pipe'});
  git('init');
  const value = ['sk', 'live', 'A'.repeat(24)].join('_');
  writeFileSync(join(cwd, 'fixture.txt'), value);
  git('add', '.'); git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture');
  const run = spawnSync(process.execPath, [script], {cwd, encoding:'utf8'});
  assert.equal(run.status, 1);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.byReason, {'credential-shaped content':1});
  assert.ok(!run.stdout.includes('fixture.txt'));
  assert.ok(!run.stdout.includes(value));
  const denied = spawnSync(process.execPath, [script, '--local-details'], {cwd, encoding:'utf8', env:{...process.env,CI:'true'}});
  assert.notEqual(denied.status,0);
  assert.ok(!denied.stdout.includes('fixture.txt'));
  const local = spawnSync(process.execPath, [script, '--local-details'], {cwd, encoding:'utf8',env:{...process.env,CI:'',GITHUB_ACTIONS:''}});
  assert.equal(local.status,1);
  assert.deepEqual(JSON.parse(local.stdout).details,[{path:'fixture.txt',reasons:['credential-shaped content']}]);
  assert.ok(!local.stdout.includes(value));
});

test('history scanner self-test source contains no literal database credential', () => {
  const source = readFileSync(new URL('../scripts/scan_history.py', import.meta.url));
  assert.deepEqual(scanEntry('scripts/scan_history.py', source), []);
});
