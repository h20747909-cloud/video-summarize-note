import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireLock, DEFAULT_WHISPER_CONFIG, sidecarPaths, buildSlim, buildMetrics } from './asr_transcribe.mjs';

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

test('旁挂路径：标准 .asr.json 推导成 .asr.slim.json / .asr.metrics.json', () => {
  const side = sidecarPaths('/w/part-01.asr.json');
  assert.equal(side.slim, '/w/part-01.asr.slim.json');
  assert.equal(side.metrics, '/w/part-01.asr.metrics.json');
});

test('旁挂路径：非标准输出名绝不覆盖 out 本身', () => {
  for (const out of ['/w/part-01.asr.json.retry-0.json', '/w/part-01.retry-0.asr.json', '/w/tmp.json', '/w/a.b.json']) {
    const side = sidecarPaths(out);
    assert.notEqual(side.slim, out, `slim 不应写回 ${out}`);
    assert.notEqual(side.metrics, out, `metrics 不应写回 ${out}`);
  }
  assert.equal(sidecarPaths('/w/part-01.asr.json.retry-0.json').slim, '/w/part-01.asr.json.retry-0.slim.json');
  assert.equal(sidecarPaths('/w/part-01.retry-0.asr.json').metrics, '/w/part-01.retry-0.asr.metrics.json');
});

test('buildSlim 只留四个字段，buildMetrics 只留置信度', () => {
  const payload = {
    engine: 'faster-whisper',
    offset: 0,
    duration: 10,
    language: 'zh',
    segments: [{
      index: 0, start: 0, end: 4, text: '文本', speaker: null, source: 'asr',
      avg_logprob: -1.2, no_speech_prob: 0.1, compression_ratio: 1.1, temperature: 0
    }]
  };
  const slim = buildSlim(payload);
  assert.deepEqual(Object.keys(slim.segments[0]), ['index', 'start', 'end', 'text']);
  assert.equal(slim.segments[0].text, '文本');
  assert.equal(slim.language, 'zh');

  const metrics = buildMetrics(payload, '/w/part-01.asr.json');
  assert.equal(metrics.part, 'part-01.asr.json');
  assert.equal(metrics.segments[0].avg_logprob, -1.2);
  assert.ok(!('text' in metrics.segments[0]), '指标旁挂不应带正文');
});
