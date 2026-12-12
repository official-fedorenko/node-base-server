import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite } from '../core/db/sqlite.js';

const mem = () => openSqlite(':memory:');

test('run, get, all: результаты и параметры', async () => {
  const db = mem();
  await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
  const r = await db.run('INSERT INTO t (name) VALUES (?)', ['a']);
  assert.deepEqual(r, { changes: 1, lastId: 1 });
  await db.run('INSERT INTO t (name) VALUES (?)', ['b']);
  assert.equal((await db.get('SELECT name FROM t WHERE id = ?', [2])).name, 'b');
  assert.equal(await db.get('SELECT * FROM t WHERE id = ?', [99]), undefined);
  assert.deepEqual((await db.all('SELECT name FROM t ORDER BY id')).map((x) => x.name), ['a', 'b']);
  await assert.rejects(db.run('INSERT INTO t (name) VALUES (?)', 'не массив'), TypeError);
  await db.close();
});

test('SQL-инъекция через параметр не срабатывает', async () => {
  const db = mem();
  await db.exec('CREATE TABLE t (name TEXT)');
  await db.run('INSERT INTO t VALUES (?)', ["x'); DROP TABLE t; --"]);
  assert.equal((await db.all('SELECT * FROM t')).length, 1);
  await db.close();
});

test('tx: коммит при успехе, откат при исключении, результат возвращается', async () => {
  const db = mem();
  await db.exec('CREATE TABLE t (n INTEGER)');
  const out = await db.tx(async (tx) => { await tx.run('INSERT INTO t VALUES (1)'); return 'готово'; });
  assert.equal(out, 'готово');
  await assert.rejects(db.tx(async (tx) => { await tx.run('INSERT INTO t VALUES (2)'); throw new Error('сбой'); }), /сбой/);
  assert.deepEqual((await db.all('SELECT n FROM t')).map((x) => x.n), [1]);
  await db.close();
});

test('очередь: запросы вне транзакции ждут её завершения, порядок сохраняется', async () => {
  const db = mem();
  await db.exec('CREATE TABLE t (n INTEGER)');
  const order = [];
  const slow = db.tx(async (tx) => {
    await tx.run('INSERT INTO t VALUES (1)');
    await new Promise((r) => setTimeout(r, 50));
    await tx.run('INSERT INTO t VALUES (2)');
    order.push('tx');
  });
  const outside = db.all('SELECT n FROM t ORDER BY n').then((rows) => { order.push('read'); return rows; });
  await slow;
  const rows = await outside;
  assert.deepEqual(order, ['tx', 'read']);
  assert.deepEqual(rows.map((x) => x.n), [1, 2]); // чтение не увидело половину транзакции
  await db.close();
});

test('ошибка операции не ломает очередь', async () => {
  const db = mem();
  await assert.rejects(db.run('INSERT INTO нет_такой VALUES (1)'));
  assert.equal((await db.get('SELECT 1 AS x')).x, 1);
  await db.close();
});

test('вызов db.* внутри db.tx отклоняется вместо зависания', async () => {
  const db = mem();
  await db.exec('CREATE TABLE t (n INTEGER)');
  await assert.rejects(db.tx(async () => { await db.run('INSERT INTO t VALUES (1)'); }), /внутри db\.tx/);
  await assert.rejects(db.tx(async () => { await db.tx(async () => {}); }), /внутри db\.tx/);
  assert.equal((await db.all('SELECT * FROM t')).length, 0);
  await db.close();
});

test('tx нельзя использовать после завершения транзакции', async () => {
  const db = mem();
  let leaked;
  await db.tx(async (tx) => { leaked = tx; });
  assert.throws(() => leaked.run('SELECT 1'), /после завершения/);
  await db.close();
});

test('внешние ключи включены, CHECK работает', async () => {
  const db = mem();
  await db.exec('CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (pid INTEGER REFERENCES p(id), v INTEGER CHECK (v > 0))');
  await assert.rejects(db.run('INSERT INTO c VALUES (5, 1)'), /FOREIGN KEY/);
  await db.run('INSERT INTO p VALUES (5)');
  await assert.rejects(db.run('INSERT INTO c VALUES (5, 0)'), /CHECK/);
  await db.close();
});

test('close: дожидается очереди, после него операции отклоняются, повтор безопасен', async () => {
  const db = mem();
  await db.exec('CREATE TABLE t (n INTEGER)');
  const pending = db.run('INSERT INTO t VALUES (1)');
  const closing = db.close();
  await assert.rejects(db.get('SELECT 1'), /закрыта/);
  assert.equal((await pending).changes, 1);
  await closing;
  await db.close();
});

test('файловая база: WAL включён, резервная копия через VACUUM INTO', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nbs-db-'));
  const db = openSqlite(join(dir, 'db.sqlite'));
  assert.equal((await db.get('PRAGMA journal_mode')).journal_mode, 'wal');
  await db.exec('CREATE TABLE t (n INTEGER)');
  await db.run('INSERT INTO t VALUES (7)');
  const copy = join(dir, 'copy.sqlite');
  await db.backupTo(copy);
  assert.ok(existsSync(copy));
  const restored = openSqlite(copy);
  assert.equal((await restored.get('SELECT n FROM t')).n, 7);
  await restored.close();
  await db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('параметры: boolean в 1/0, Buffer и null проходят, undefined, Date и объекты отклоняются', async () => {
  const db = mem();
  await db.exec('CREATE TABLE t (a, b, c)');
  await db.run('INSERT INTO t VALUES (?, ?, ?)', [true, Buffer.from('ab'), null]);
  const row = await db.get('SELECT * FROM t');
  assert.equal(row.a, 1);
  assert.deepEqual(Buffer.from(row.b), Buffer.from('ab'));
  assert.equal(row.c, null);
  await assert.rejects(db.run('INSERT INTO t (a) VALUES (?)', [undefined]), /Параметр 1.*undefined/);
  await assert.rejects(db.run('INSERT INTO t (a) VALUES (?)', [new Date(0)]), /Date/);
  await assert.rejects(db.run('INSERT INTO t (a) VALUES (?)', [{ x: 1 }]), /недопустимый тип/);
  assert.equal((await db.all('SELECT * FROM t')).length, 1);
  await db.close();
});

test('таймер, созданный внутри tx и сработавший после неё, не считается вложенным вызовом', async () => {
  const db = mem();
  await db.exec('CREATE TABLE t (n INTEGER)');
  const later = new Promise((resolve) => {
    db.tx(async () => { setTimeout(() => resolve(db.run('INSERT INTO t VALUES (1)')), 20); });
  });
  assert.equal((await later).changes, 1);
  await db.close();
});

test('close внутри tx отклоняется, а не зависает', async () => {
  const db = mem();
  await assert.rejects(db.tx(async () => { await db.close(); }), /внутри db\.tx/);
  await db.close();
});
