import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv, loadConfig, ConfigError } from '../config.js';

test('parseEnv: комментарии, кавычки, export, BOM, CRLF', () => {
  const env = parseEnv('﻿# c\r\nA=1\r\nexport B = два # хвост\nC="x # y" # z\nD=\'q\'\n=bad\n1X=bad\nE=a#b\n');
  assert.deepEqual(env, { A: '1', B: 'два', C: 'x # y', D: 'q', E: 'a#b' });
});

test('loadConfig: значения по умолчанию без .env', () => {
  const cfg = loadConfig({ root: tmpdir(), env: {}, file: 'нет-такого.env' });
  assert.equal(cfg.port, 3000);
  assert.equal(cfg.siteUrl, 'http://localhost:3000');
  assert.deepEqual(cfg.langs, ['en']);
  assert.equal(cfg.multiLang, false);
  assert.equal(cfg.cookieSecure, null);
  assert.equal(cfg.isProd, false);
});

test('loadConfig: окружение сильнее файла, пустое считается незаданным', () => {
  const root = mkdtempSync(join(tmpdir(), 'nbs-'));
  try {
    writeFileSync(join(root, '.env'), 'PORT=4000\nLANGS=lt,en,ru\nDEFAULT_LANG=lt\nSITE_URL=https://example.com/\n');
    const cfg = loadConfig({ root, env: { PORT: '5000', LANGS: '' } });
    assert.equal(cfg.port, 5000);
    assert.deepEqual(cfg.langs, ['lt', 'en', 'ru']);
    assert.equal(cfg.defaultLang, 'lt');
    assert.equal(cfg.multiLang, true);
    assert.equal(cfg.siteUrl, 'https://example.com');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadConfig: все ошибки собираются разом', () => {
  assert.throws(
    () => loadConfig({ root: tmpdir(), file: 'x', env: { PORT: '99999', SITE_URL: 'ftp://a', LANGS: 'en,en', DEFAULT_LANG: 'ru', COOKIE_SECURE: 'maybe', TRUST_PROXY: '-1' } }),
    (err) => err instanceof ConfigError && err.problems.length === 6,
  );
});

test('loadConfig: объект заморожен', () => {
  const cfg = loadConfig({ root: tmpdir(), env: {}, file: 'x' });
  assert.throws(() => { 'use strict'; cfg.port = 1; }, TypeError);
});

test('loadConfig: вложенные langs и dirs заморожены', () => {
  const cfg = loadConfig({ root: tmpdir(), env: {}, file: 'x' });
  assert.throws(() => cfg.langs.push('xx'), TypeError);
  assert.throws(() => { cfg.dirs.public = '/'; }, TypeError);
});

test('loadConfig: production требует SESSION_SECRET, setup.js может отключить проверку', () => {
  const base = { root: tmpdir(), file: 'x' };
  assert.throws(() => loadConfig({ ...base, env: { NODE_ENV: 'production' } }), ConfigError);
  assert.equal(loadConfig({ ...base, env: { NODE_ENV: 'production' }, requireSecret: false }).isProd, true);
  assert.equal(loadConfig({ ...base, env: { NODE_ENV: 'production', SESSION_SECRET: 's' } }).sessionSecret, 's');
});

test('loadConfig: PORT=0 требует явный SITE_URL', () => {
  const base = { root: tmpdir(), file: 'x' };
  assert.throws(() => loadConfig({ ...base, env: { PORT: '0' } }), ConfigError);
  assert.equal(loadConfig({ ...base, env: { PORT: '0', SITE_URL: 'http://localhost:1' } }).port, 0);
});

test('loadConfig: язык api зарезервирован', () => {
  assert.throws(() => loadConfig({ root: tmpdir(), file: 'x', env: { LANGS: 'en,api' } }), ConfigError);
});

test('loadConfig: TRUST_PROXY, COOKIE_SECURE, SITE_URL с путём, DEFAULT_LANG по умолчанию', () => {
  const cfg = loadConfig({ root: tmpdir(), file: 'x', env: { TRUST_PROXY: '2', COOKIE_SECURE: 'TRUE', SITE_URL: 'https://a.com/sub/', LANGS: 'ru,en' } });
  assert.equal(cfg.trustProxy, 2);
  assert.equal(cfg.cookieSecure, true);
  assert.equal(cfg.siteUrl, 'https://a.com/sub');
  assert.equal(cfg.defaultLang, 'ru');
  assert.equal(loadConfig({ root: tmpdir(), file: 'x', env: { COOKIE_SECURE: 'false' } }).cookieSecure, false);
});
