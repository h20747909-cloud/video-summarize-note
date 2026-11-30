import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireLock, DEFAULT_WHISPER_CONFIG } from './asr_transcribe.mjs';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('ASR 锁会挡住第二个并发转写', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2n-lock-'));
  const lockPath = path.join(dir, '.asr.lock');

  const release = await acquireLock(lockPath, 30, 60, 50);
  await assert.rejects(
    () => acquireLock(lockPath, 1, 60, 50),
    /CPU_LOCK_TIMEOUT|WHISPER_LOCK_TIMEOUT/,
    '第二个转写应该排队等锁，而不是同时加载模型'
  );
  await release();
});

test('释放锁之后可以再次拿到锁', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2n-lock-'));
  const lockPath = path.join(dir, '.asr.lock');

  const release = await acquireLock(lockPath, 5, 60, 50);
  await release();

  const again = await acquireLock(lockPath, 5, 60, 50);
  assert.ok(again);
  await again();
});

test('模块默认参数必须与 references/pipeline-config.json 一致', async () => {
  const cfg = JSON.parse(await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8'));
  const { _comment, model_options, ...declared } = cfg.whisper;
  assert.deepEqual(DEFAULT_WHISPER_CONFIG, declared);
});

test('配置里的模型默认值是 small（目标服务器 1 核 / 3GB）', async () => {
  const cfg = JSON.parse(await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8'));
  assert.equal(cfg.whisper.model, 'small');
});

test('配置里有 CPU 锁与运行时段（小服务器要串行）', async () => {
  const cfg = JSON.parse(await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8'));
  assert.equal(cfg.runtime.cpu_lock, true);
  assert.ok(cfg.runtime.lock_timeout_seconds > 0);
});

test('配置里没有云端 ASR 端点与密钥', async () => {
  const raw = await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8');
  assert.ok(!/api\.minimax/i.test(raw));
  assert.ok(!/api\.minimax/i.test(raw));
  assert.ok(!/MINIMAX_API_KEY/.test(raw));
  assert.ok(!/speech_to_text/.test(raw));
});
