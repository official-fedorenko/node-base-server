import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger, formatLine } from '../core/log.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'nbs-log-'));

test('formatLine: одна строка, переводы строк экранированы, Error сериализуется', () => {
  const d = new Date('2026-01-02T03:04:05.000Z');
  const line = formatLine(d, 'info', 'a\nb\r2026 ERROR fake', { err: new Error('boom'), n: 1 });
  assert.equal(line.includes('\n'), false);
  assert.match(line, /^2026-01-02T03:04:05.000Z INFO  a\\x0ab\\x0d2026 ERROR fake \{/);
  assert.match(line, /"message":"boom"/);
  const circular = {}; circular.self = circular;
  assert.match(formatLine(d, 'warn', 'x', circular), /не сериализуется/);
});

test('файл по дням, уровень, создание папки, close дописывает очередь', async () => {
  const dir = join(tmp(), 'logs'); // папки ещё нет
  let now = new Date(2026, 0, 2, 10);
  const log = createLogger({ dir, level: 'info', console: false, now: () => now });
  log.debug('скрыто');
  log.info('первая');
  now = new Date(2026, 0, 3, 10);
  log.warn('вторая', { a: 1 });
  await log.close();
  assert.deepEqual(readdirSync(dir).sort(), ['2026-01-02.log', '2026-01-03.log']);
  const d1 = readFileSync(join(dir, '2026-01-02.log'), 'utf8');
  assert.match(d1, /INFO  первая\n$/);
  assert.doesNotMatch(d1, /скрыто/);
  assert.match(readFileSync(join(dir, '2026-01-03.log'), 'utf8'), /WARN  вторая \{"a":1\}\n$/);
  rmSync(join(dir, '..'), { recursive: true, force: true });
});

test('cleanup: удаляет логи старше keepDays, чужие файлы не трогает', async () => {
  const dir = tmp();
  for (const n of ['2026-01-01.log', '2026-01-20.log', '2026-02-01.log', 'notes.txt', '2026-01-01.log.bak']) writeFileSync(join(dir, n), 'x');
  const log = createLogger({ dir, keepDays: 14, console: false, now: () => new Date(2026, 1, 1, 12) });
  await log.cleanup();
  assert.deepEqual(readdirSync(dir).sort(), ['2026-01-01.log.bak', '2026-01-20.log', '2026-02-01.log', 'notes.txt']);
  await log.close();
  rmSync(dir, { recursive: true, force: true });
});

test('после close запись игнорируется; без dir файлов нет', async () => {
  const dir = tmp();
  const log = createLogger({ dir, console: false, now: () => new Date(2026, 0, 2) });
  await log.close();
  log.info('поздно');
  assert.equal(existsSync(join(dir, '2026-01-02.log')), false);
  createLogger({ console: false }).info('в никуда');
  rmSync(dir, { recursive: true, force: true });
});

test('formatLine: управляющие символы, NEL и разделители строк экранируются, в meta тоже', () => {
  const d = new Date(0);
  const bad = 'a\x1b[31m\x85b' + String.fromCharCode(0x2028) + 'c';
  const line = formatLine(d, 'info', bad, { k: 'x' + String.fromCharCode(0x2029) });
  const unsafe = new RegExp('[\x00-\x1f\x7f-\x9f' + String.fromCharCode(0x2028, 0x2029) + ']');
  assert.equal(unsafe.test(line), false);
  assert.match(line, /a\\x1b\[31m\\x85b\\u2028c/);
  assert.match(line, /x\\u2029/);
});

test('запись во время close() не принимается, принятые до него записываются', async () => {
  const dir = tmp();
  const log = createLogger({ dir, console: false, now: () => new Date(2026, 0, 2) });
  log.info('до');
  const closing = log.close();
  log.info('во время');
  await closing;
  const text = readFileSync(join(dir, '2026-01-02.log'), 'utf8');
  assert.match(text, /до\n/);
  assert.doesNotMatch(text, /во время/);
  rmSync(dir, { recursive: true, force: true });
});

test('ошибка создания папки не роняет процесс и close не бросает', async () => {
  const dir = tmp();
  const file = join(dir, 'файл');
  writeFileSync(file, 'x');
  const log = createLogger({ dir: join(file, 'logs'), console: false }); // путь внутри файла
  log.info('мимо');
  await log.close();
  rmSync(dir, { recursive: true, force: true });
});

test('смена дня при незавершённой очереди: записи попадают в свои файлы', async () => {
  const dir = tmp();
  let day = 2;
  const log = createLogger({ dir, console: false, now: () => new Date(2026, 0, day) });
  log.info('один');
  day = 3;
  log.info('два');
  day = 4;
  log.info('три');
  await log.close();
  for (const [d, word] of [['02', 'один'], ['03', 'два'], ['04', 'три']]) {
    assert.match(readFileSync(join(dir, `2026-01-${d}.log`), 'utf8'), new RegExp(word));
  }
  rmSync(dir, { recursive: true, force: true });
});
