import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger, formatLine } from '../core/log.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'nbs-log-'));

test('formatLine: one line, newlines are escaped, Error is serialized', () => {
  const d = new Date('2026-01-02T03:04:05.000Z');
  const line = formatLine(d, 'info', 'a\nb\r2026 ERROR fake', { err: new Error('boom'), n: 1 });
  assert.equal(line.includes('\n'), false);
  assert.match(line, /^2026-01-02T03:04:05.000Z INFO  a\\x0ab\\x0d2026 ERROR fake \{/);
  assert.match(line, /"message":"boom"/);
  const circular = {}; circular.self = circular;
  assert.match(formatLine(d, 'warn', 'x', circular), /not serializable/);
});

test('file per day, level, folder creation, close flushes the queue', async () => {
  const dir = join(tmp(), 'logs'); // the folder does not exist yet
  let now = new Date(2026, 0, 2, 10);
  const log = createLogger({ dir, level: 'info', console: false, now: () => now });
  log.debug('hidden');
  log.info('first');
  now = new Date(2026, 0, 3, 10);
  log.warn('second', { a: 1 });
  await log.close();
  assert.deepEqual(readdirSync(dir).sort(), ['2026-01-02.log', '2026-01-03.log']);
  const d1 = readFileSync(join(dir, '2026-01-02.log'), 'utf8');
  assert.match(d1, /INFO  first\n$/);
  assert.doesNotMatch(d1, /hidden/);
  assert.match(readFileSync(join(dir, '2026-01-03.log'), 'utf8'), /WARN  second \{"a":1\}\n$/);
  rmSync(join(dir, '..'), { recursive: true, force: true });
});

test('cleanup: deletes logs older than keepDays, does not touch foreign files', async () => {
  const dir = tmp();
  for (const n of ['2026-01-01.log', '2026-01-20.log', '2026-02-01.log', 'notes.txt', '2026-01-01.log.bak']) writeFileSync(join(dir, n), 'x');
  const log = createLogger({ dir, keepDays: 14, console: false, now: () => new Date(2026, 1, 1, 12) });
  await log.cleanup();
  assert.deepEqual(readdirSync(dir).sort(), ['2026-01-01.log.bak', '2026-01-20.log', '2026-02-01.log', 'notes.txt']);
  await log.close();
  rmSync(dir, { recursive: true, force: true });
});

test('after close writing is ignored; without dir there are no files', async () => {
  const dir = tmp();
  const log = createLogger({ dir, console: false, now: () => new Date(2026, 0, 2) });
  await log.close();
  log.info('too late');
  assert.equal(existsSync(join(dir, '2026-01-02.log')), false);
  createLogger({ console: false }).info('into nowhere');
  rmSync(dir, { recursive: true, force: true });
});

test('formatLine: control characters, NEL and line separators are escaped, in meta too', () => {
  const d = new Date(0);
  const bad = 'a\x1b[31m\x85b' + String.fromCharCode(0x2028) + 'c';
  const line = formatLine(d, 'info', bad, { k: 'x' + String.fromCharCode(0x2029) });
  const unsafe = new RegExp('[\x00-\x1f\x7f-\x9f' + String.fromCharCode(0x2028, 0x2029) + ']');
  assert.equal(unsafe.test(line), false);
  assert.match(line, /a\\x1b\[31m\\x85b\\u2028c/);
  assert.match(line, /x\\u2029/);
});

test('a write during close() is not accepted, writes accepted before it are flushed', async () => {
  const dir = tmp();
  const log = createLogger({ dir, console: false, now: () => new Date(2026, 0, 2) });
  log.info('before');
  const closing = log.close();
  log.info('during');
  await closing;
  const text = readFileSync(join(dir, '2026-01-02.log'), 'utf8');
  assert.match(text, /before\n/);
  assert.doesNotMatch(text, /during/);
  rmSync(dir, { recursive: true, force: true });
});

test('a folder creation error does not crash the process and close does not throw', async () => {
  const dir = tmp();
  const file = join(dir, 'file');
  writeFileSync(file, 'x');
  const log = createLogger({ dir: join(file, 'logs'), console: false }); // a path inside a file
  log.info('missed');
  await log.close();
  rmSync(dir, { recursive: true, force: true });
});

test('day change with an unfinished queue: records go to their own files', async () => {
  const dir = tmp();
  let day = 2;
  const log = createLogger({ dir, console: false, now: () => new Date(2026, 0, day) });
  log.info('one');
  day = 3;
  log.info('two');
  day = 4;
  log.info('three');
  await log.close();
  for (const [d, word] of [['02', 'one'], ['03', 'two'], ['04', 'three']]) {
    assert.match(readFileSync(join(dir, `2026-01-${d}.log`), 'utf8'), new RegExp(word));
  }
  rmSync(dir, { recursive: true, force: true });
});
