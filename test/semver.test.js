import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVersion, compareVersions, satisfies, validateRange, latestTag, coreRelease, SemverError } from '../core/semver.js';

test('parseVersion: only X.Y.Z', () => {
  assert.deepEqual(parseVersion('1.20.3'), [1, 20, 3]);
  for (const bad of ['1.2', '1.2.3.4', 'v1.2.3', '1.2.3-beta', '01.2.3', '1.02.3', '01.2.3a', '', ' 1.2.3', 1, null, '1.2.x', '9999999999.0.0']) {
    assert.throws(() => parseVersion(bad), SemverError, String(bad));
  }
});

test('compareVersions: numeric comparison, not string', () => {
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('0.9.9', '1.0.0'), -1);
});

test('satisfies: exact version and operators', () => {
  assert.equal(satisfies('1.2.3', '1.2.3'), true);
  assert.equal(satisfies('1.2.4', '1.2.3'), false);
  assert.equal(satisfies('1.2.3', '>=1.2.3'), true);
  assert.equal(satisfies('1.2.3', '>1.2.3'), false);
  assert.equal(satisfies('1.2.3', '<=1.2.3'), true);
  assert.equal(satisfies('1.2.3', '<1.2.3'), false);
});

test('satisfies: a space means "and"', () => {
  assert.equal(satisfies('0.5.0', '>=0.1.0 <1.0.0'), true);
  assert.equal(satisfies('1.0.0', '>=0.1.0 <1.0.0'), false);
  assert.equal(satisfies('0.0.9', '>=0.1.0 <1.0.0'), false);
  assert.equal(satisfies('2.0.0', '  >=1.0.0   <3.0.0  '), true);
});

test('satisfies: caret follows semver rules', () => {
  assert.equal(satisfies('1.9.9', '^1.2.3'), true);
  assert.equal(satisfies('2.0.0', '^1.2.3'), false);
  assert.equal(satisfies('1.2.2', '^1.2.3'), false);
  assert.equal(satisfies('0.2.9', '^0.2.3'), true);
  assert.equal(satisfies('0.3.0', '^0.2.3'), false);
  assert.equal(satisfies('0.0.3', '^0.0.3'), true);
  assert.equal(satisfies('0.0.4', '^0.0.3'), false);
});

test('validateRange: unclear input is rejected, not silently accepted', () => {
  for (const bad of ['', '   ', '~1.2.3', '1.x', '*', '>=1.0.0 || <0.5.0', '>= 1.0.0', '=1.2.3', '1.2', '^1.2.3-beta', '01.2.3', 'latest', 5, null, 'a'.repeat(101)]) {
    assert.throws(() => validateRange(bad), SemverError, String(bad));
  }
  assert.equal(validateRange('>=0.1.0 <1.0.0'), true);
});

test('latestTag: picks the highest version, ignores foreign tags and prereleases', () => {
  assert.equal(latestTag(['v1.2.0', 'v1.10.0', 'v1.9.5']), 'v1.10.0');
  assert.equal(latestTag(['1.0.0', 'v1.0.1', 'nightly', 'v2.0.0-beta', 'release-3']), 'v1.0.1');
  assert.equal(latestTag([]), undefined);
  assert.equal(latestTag(['main', 'latest']), undefined);
});

test('coreRelease: drops prerelease and build parts, rejects what is not X.Y.Z', () => {
  assert.equal(coreRelease('0.2.0'), '0.2.0');
  assert.equal(coreRelease('0.2.0-beta.1'), '0.2.0');
  assert.equal(coreRelease('1.0.0+abc'), '1.0.0');
  assert.throws(() => coreRelease('beta'), SemverError);
  assert.throws(() => coreRelease(undefined), SemverError);
});
