import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { killTree } from '../core/setup/git.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('killTree: the grandchildren die with the child', async () => {
  // The parent starts a grandchild that sleeps for a minute and prints its pid.
  const parent = spawn(process.execPath, ['-e', "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); console.log(c.pid); setTimeout(() => {}, 60000);"], { detached: process.platform !== 'win32', windowsHide: true });
  const grandchild = await new Promise((resolve) => parent.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
  assert.ok(alive(grandchild), 'the grandchild is running');
  const closed = new Promise((r) => parent.on('close', r));
  killTree(parent);
  await closed;
  for (let i = 0; i < 40 && alive(grandchild); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(grandchild), false, 'the grandchild is gone');
});
