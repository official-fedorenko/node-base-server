import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setEnvValue, formatValue } from '../core/setup/env.js';
import { runWizard } from '../core/setup/wizard.js';
import { main } from '../core/setup/index.js';
import { parseEnv, ConfigError } from '../config.js';

const QUESTION_COUNT = 5;
const EXAMPLE = join(import.meta.dirname, '..', '.env.example');

/** Временный корень проекта с настоящим .env.example. */
function project({ env, example = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nbs-setup-'));
  if (example) copyFileSync(EXAMPLE, join(root, '.env.example'));
  if (env !== undefined) writeFileSync(join(root, '.env'), env);
  return { root, envPath: join(root, '.env'), done: () => rmSync(root, { recursive: true, force: true }) };
}

function capture() {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (c) => { text += c; });
  return { stream, get text() { return text; } };
}

test('setEnvValue: заполняет пустое на месте, дописывает отсутствующее, заданное не трогает', () => {
  assert.equal(setEnvValue('A=1\nSECRET=\nB=2\n', 'SECRET', 'xyz'), 'A=1\nSECRET=xyz\nB=2\n');
  assert.equal(setEnvValue('A=1\n', 'B', '2'), 'A=1\nB=2\n');
  assert.equal(setEnvValue('A=1', 'B', '2'), 'A=1\nB=2\n');
  assert.equal(setEnvValue('', 'B', '2'), 'B=2\n');
  assert.equal(setEnvValue('A=1\n', 'A', '9'), 'A=1\n');
  assert.equal(setEnvValue('A="x y"\n', 'A', '9'), 'A="x y"\n');
});

test('setEnvValue: CRLF и комментарии сохраняются, дубли: действует последняя строка', () => {
  assert.equal(setEnvValue('# c\r\nA=\r\nB=2\r\n', 'A', '1'), '# c\r\nA=1\r\nB=2\r\n');
  assert.equal(setEnvValue('A=\r\n', 'B', '2'), 'A=\r\nB=2\r\n');
  assert.equal(setEnvValue('A=1\nA=\n', 'A', '5'), 'A=1\nA=5\n');
  assert.equal(setEnvValue('A=\nA=1\n', 'A', '5'), 'A=\nA=1\n');
});

test('setEnvValue и formatValue: безопасные значения, плохие отклоняются', () => {
  assert.equal(parseEnv(setEnvValue('', 'K', 'a b # c'))['K'], 'a b # c');
  assert.equal(parseEnv(setEnvValue('', 'K', 'say "hi"'))['K'], 'say "hi"');
  assert.throws(() => formatValue('a\nb'), /переводы строк/);
  assert.throws(() => formatValue('a"b\'c d'), /одновременно/);
  assert.throws(() => setEnvValue('', 'lower', '1'), /Недопустимое имя/);
  assert.throws(() => setEnvValue('', 'A=B|C', '1'), /Недопустимое имя/);
});

test('мастер без диалога: новый .env из .env.example, секрет сгенерирован, права и комментарии', async () => {
  const p = project();
  const r = await runWizard({ root: p.root, env: {} });
  assert.deepEqual([r.created, r.secretGenerated], [true, true]);
  const text = readFileSync(p.envPath, 'utf8');
  const v = parseEnv(text);
  assert.match(v.SESSION_SECRET, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(v.PORT, '3000');
  assert.equal(v.SITE_URL, 'http://localhost:3000');
  assert.equal(v.DEFAULT_LANG, 'lt');
  assert.match(text, /# Порт и публичный адрес сайта/); // комментарии примера сохранены
  p.done();
});

test('мастер: флаги сильнее окружения, SITE_URL и DEFAULT_LANG вычисляются от ответов', async () => {
  const p = project();
  await runWizard({ root: p.root, flags: { port: '8080', langs: 'ru,en' }, env: { PORT: '1', TRUST_PROXY: '2' } });
  const v = parseEnv(readFileSync(p.envPath, 'utf8'));
  assert.deepEqual([v.PORT, v.SITE_URL, v.LANGS, v.DEFAULT_LANG, v.TRUST_PROXY], ['8080', 'http://localhost:8080', 'ru,en', 'ru', '2']);
  p.done();
});

test('мастер: существующий .env не перезаписывается, дополняется только недостающее', async () => {
  const p = project({ env: '# мой файл\nPORT=4000\nSESSION_SECRET=\nCUSTOM=1\n' });
  const r = await runWizard({ root: p.root, flags: { port: '9999' }, env: {} });
  assert.equal(r.created, false);
  const v = parseEnv(readFileSync(p.envPath, 'utf8'));
  assert.equal(v.PORT, '4000'); // флаг не затёр заданное
  assert.equal(v.CUSTOM, '1');
  assert.ok(v.SESSION_SECRET.length >= 43); // пустой секрет заполнен
  assert.ok(readFileSync(p.envPath, 'utf8').startsWith('# мой файл\nPORT=4000\nSESSION_SECRET='));
  assert.ok(v.LANGS && v.SITE_URL); // недостающее дописано
  p.done();
});

test('мастер: повторный запуск ничего не меняет и не пересоздаёт секрет', async () => {
  const p = project();
  await runWizard({ root: p.root, env: {} });
  const first = readFileSync(p.envPath, 'utf8');
  const r = await runWizard({ root: p.root, env: {} });
  assert.equal(readFileSync(p.envPath, 'utf8'), first);
  assert.deepEqual([r.created, r.secretGenerated, r.written], [false, false, []]);
  p.done();
});

test('мастер: неверные значения без диалога дают ConfigError и не создают файл', async () => {
  const p = project();
  await assert.rejects(runWizard({ root: p.root, flags: { port: '99999' }, env: {} }), ConfigError);
  await assert.rejects(runWizard({ root: p.root, flags: { langs: 'en,api' }, env: {} }), ConfigError);
  assert.equal(existsSync(p.envPath), false);
  p.done();
});

test('мастер с диалогом: ответы используются, пустой ответ берёт значение по умолчанию, неверное переспрашивается', async () => {
  const p = project();
  const answers = { Порт: ['abc', '7000'], Адрес: [''], Языки: ['de,en'], 'Язык по умолчанию': [''], Число: ['1'] };
  const asked = [];
  const ask = async (label, def) => {
    const key = Object.keys(answers).find((k) => label.startsWith(k));
    asked.push([key, def]);
    return answers[key].length ? answers[key].shift() : def;
  };
  await runWizard({ root: p.root, env: {}, ask });
  const v = parseEnv(readFileSync(p.envPath, 'utf8'));
  assert.deepEqual([v.PORT, v.SITE_URL, v.LANGS, v.DEFAULT_LANG, v.TRUST_PROXY], ['7000', 'http://localhost:7000', 'de,en', 'de', '1']);
  assert.ok(asked.filter(([k]) => k === 'Порт').length >= 2); // после «abc» спросили снова
  p.done();
});

test('мастер с диалогом: три неверных ответа подряд заканчиваются ошибкой', async () => {
  const p = project();
  await assert.rejects(runWizard({ root: p.root, env: {}, ask: async (label, def) => (label.startsWith('Порт') ? 'abc' : def) }), ConfigError);
  assert.equal(existsSync(p.envPath), false);
  p.done();
});

test('main --yes: .env, база с миграциями ядра, секрет не выводится, повтор безопасен', async () => {
  const p = project();
  const o1 = capture();
  assert.equal(await main(['--yes', '--port=8081'], { root: p.root, env: {}, stdin: new PassThrough(), stdout: o1.stream }), 0);
  const secret = parseEnv(readFileSync(p.envPath, 'utf8')).SESSION_SECRET;
  assert.ok(existsSync(join(p.root, 'data', 'db.sqlite')));
  assert.match(o1.text, /\.env создан/);
  assert.match(o1.text, /Готово/);
  assert.equal(o1.text.includes(secret), false);

  const o2 = capture();
  assert.equal(await main([], { root: p.root, env: {}, stdin: new PassThrough(), stdout: o2.stream }), 0); // stdin не TTY: без диалога
  assert.match(o2.text, /уже в порядке/);
  assert.equal(parseEnv(readFileSync(p.envPath, 'utf8')).SESSION_SECRET, secret);
  p.done();
});

test('main: справка, неизвестный флаг, нереализованная и неизвестная команды, ошибка настроек', async () => {
  const run = async (argv, env = {}) => {
    const p = project();
    const o = capture();
    const code = await main(argv, { root: p.root, env, stdin: new PassThrough(), stdout: o.stream });
    p.done();
    return [code, o.text];
  };
  assert.deepEqual((await run(['--help']))[0], 0);
  assert.match((await run(['--help']))[1], /Использование/);
  assert.equal((await run(['--nope']))[0], 2);
  const [c1, t1] = await run(['backup']);
  assert.equal(c1, 2);
  assert.match(t1, /пока не реализована/);
  assert.match((await run(['frobnicate']))[1], /Неизвестная команда/);
  const [c2, t2] = await run(['--yes', '--port=99999']);
  assert.equal(c2, 1);
  assert.match(t2, /PORT/);
});

test('setEnvValue force: заменяет заданное значение (для образцов из .env.example)', () => {
  assert.equal(setEnvValue('A=1\n', 'A', '9', { force: true }), 'A=9\n');
});

test('инъекция через значения: переводы строк в флаге не создают чужие ключи, файл не появляется', async () => {
  const p = project();
  await assert.rejects(runWizard({ root: p.root, flags: { 'site-url': 'http://x.com/\nSESSION_SECRET=evil' }, env: {} }), /переводы строк/);
  assert.equal(existsSync(p.envPath), false);
  p.done();
});

test('запись в существующий .env идёт через временный файл: он не остаётся, при сбое .env цел', async () => {
  const p = project({ env: 'PORT=4000\n' });
  await runWizard({ root: p.root, env: {} });
  assert.equal(existsSync(`${p.envPath}.tmp`), false);
  assert.ok(parseEnv(readFileSync(p.envPath, 'utf8')).SESSION_SECRET);

  const q = project({ env: 'PORT=4000\n' });
  mkdirSync(`${q.envPath}.tmp`); // временный файл создать нельзя: имитация сбоя записи
  await assert.rejects(runWizard({ root: q.root, env: {} }));
  assert.equal(readFileSync(q.envPath, 'utf8'), 'PORT=4000\n');
  p.done(); q.done();
});

test('SESSION_SECRET из окружения записывается и не печатается, короткий отклоняется', async () => {
  const p = project();
  const lines = [];
  const secret = 'e'.repeat(40);
  const r = await runWizard({ root: p.root, env: { SESSION_SECRET: secret }, out: (l) => lines.push(l) });
  assert.equal(r.secretGenerated, false);
  assert.equal(parseEnv(readFileSync(p.envPath, 'utf8')).SESSION_SECRET, secret);
  assert.equal(lines.join('\n').includes(secret), false);
  p.done();
  const q = project();
  await assert.rejects(runWizard({ root: q.root, env: { SESSION_SECRET: 'short' } }), /SESSION_SECRET/);
  q.done();
});

test('production: адрес сайта по умолчанию запрещён, явный или введённый разрешён; NODE_ENV проверяется', async () => {
  const p = project();
  await assert.rejects(runWizard({ root: p.root, flags: { 'node-env': 'production' }, env: {} }), /SITE_URL: для production/);
  await runWizard({ root: p.root, flags: { 'node-env': 'production', 'site-url': 'https://example.com' }, env: {} });
  assert.equal(parseEnv(readFileSync(p.envPath, 'utf8')).NODE_ENV, 'production');
  const q = project();
  await assert.rejects(runWizard({ root: q.root, flags: { 'node-env': 'prod' }, env: {} }), /NODE_ENV/);
  p.done(); q.done();
});

test('переменная окружения без диалога берётся с пометкой источника, в диалоге становится подсказкой', async () => {
  const p = project();
  const lines = [];
  await runWizard({ root: p.root, env: { PORT: '8080' }, out: (l) => lines.push(l) });
  assert.ok(lines.includes('PORT=8080 (из переменной окружения)'));
  assert.ok(lines.some((l) => /Без вопросов взяты значения по умолчанию: .*SITE_URL/.test(l)));
  p.done();

  const q = project();
  const defaults = {};
  await runWizard({ root: q.root, env: { PORT: '8080' }, ask: async (label, def) => { defaults[label.split(' ')[0]] = def; return ''; } });
  assert.equal(defaults['Порт'], '8080'); // вопрос задан, подсказка из окружения
  assert.equal(parseEnv(readFileSync(q.envPath, 'utf8')).PORT, '8080');
  q.done();
});

test('неверное значение в существующем .env: без повторных вопросов и с подсказкой исправить вручную', async () => {
  const p = project({ env: 'PORT=abc\n' });
  let asked = 0;
  await assert.rejects(
    runWizard({ root: p.root, env: {}, ask: async (label, def) => { asked += 1; return def; } }),
    (e) => e instanceof ConfigError && /PORT.*исправьте его там/.test(e.message),
  );
  assert.equal(readFileSync(p.envPath, 'utf8'), 'PORT=abc\n');
  assert.ok(asked <= QUESTION_COUNT); // каждый вопрос не больше одного раза (повтора нет)
  p.done();
});

test('вывод значений: переводы строк в значении не создают поддельную строку', async () => {
  const p = project();
  const lines = [];
  await assert.rejects(runWizard({ root: p.root, flags: { 'site-url': 'http://x.com/\nSESSION_SECRET=evil' }, env: {}, out: (l) => lines.push(l) }));
  assert.ok(lines.every((l) => !l.includes('\n')));
  assert.ok(lines.some((l) => l.startsWith('SITE_URL="http://x.com/\\nSESSION_SECRET=evil"')));
  p.done();
});
