import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireLock, withCpuLock } from './resource_lock.mjs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('锁会挡住第二个持有者', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2n-lock-'));
  const lockPath = path.join(dir, 'cpu.lock');
  const release = await acquireLock(lockPath, 30, 60, 50);
  await assert.rejects(
    () => acquireLock(lockPath, 1, 60, 50),
    /CPU_LOCK_TIMEOUT/
  );
  await release();
});

test('释放之后能重新拿到锁', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2n-lock-'));
  const lockPath = path.join(dir, 'cpu.lock');
  const release = await acquireLock(lockPath, 5, 60, 50);
  await release();
  const again = await acquireLock(lockPath, 5, 60, 50);
  assert.ok(again);
  await again();
});

test('withCpuLock 会把函数包在锁里跑完再释放', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2n-lock-'));
  const lockPath = path.join(dir, 'cpu.lock');
  let ran = false;
  const result = await withCpuLock(
    async () => { ran = true; return 'done'; },
    { lockPath, timeoutSeconds: 5 }
  );
  assert.equal(result, 'done');
  assert.equal(ran, true);
  // 锁已释放，可以再拿
  const again = await acquireLock(lockPath, 5, 60, 50);
  await again();
});

test('函数抛错时锁也会被释放', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2n-lock-'));
  const lockPath = path.join(dir, 'cpu.lock');
  await assert.rejects(
    () => withCpuLock(async () => { throw new Error('boom'); }, { lockPath, timeoutSeconds: 5 }),
    /boom/
  );
  const again = await acquireLock(lockPath, 5, 60, 50);
  await again();
});
