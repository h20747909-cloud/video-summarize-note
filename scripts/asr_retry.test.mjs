import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeWindows, glossaryPrompt, overlayText, retryTmpPath, runRetry } from './asr_retry.mjs';
import { sidecarPaths } from './asr_transcribe.mjs';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('相邻的低置信片段合并成一个窗口', () => {
  const windows = mergeWindows([
    { start: 100, end: 102 },
    { start: 102.5, end: 105 },
    { start: 200, end: 203 }
  ], 100);
  assert.equal(windows.length, 2);
  // 窗口用音频内相对时间：全局 105 减去 offset 100 再加 1 秒 padding = 6
  assert.ok(windows[0].end >= 6);
  assert.equal(windows[1].start, 99);
});

test('窗口用音频内相对时间（全局时间减去 offset）', () => {
  const windows = mergeWindows([{ start: 390, end: 392 }], 390);
  assert.ok(windows[0].start >= 0);
  assert.ok(windows[0].end <= 3);
});

test('没有低置信片段时没有窗口', () => {
  assert.equal(mergeWindows([], 0).length, 0);
});

test('术语表抽词：跳过表头与说明列', () => {
  const markdown = [
    '| 词 | 标准写法 | 说明 |',
    '|---|---|---|',
    '| K8s | Kubernetes | 口语简称统一写全称 |',
    '| 依赖注入 | 依赖注入 | 英文写 dependency injection |'
  ].join('\n');
  const prompt = glossaryPrompt(markdown);
  assert.match(prompt, /K8s/);
  assert.match(prompt, /Kubernetes/);
  assert.ok(!prompt.includes('标准写法'));
});

test('重转文本按时间比例摊回原分段', () => {
  const segments = [
    { index: 0, start: 0, end: 2, text: '旧0' },
    { index: 1, start: 2, end: 4, text: '旧1' }
  ];
  const touched = overlayText(segments, 'abcdefghij', 0, 4);
  assert.equal(touched, 2);
  assert.equal(segments[0].text.length + segments[1].text.length, 10);
  assert.ok(!segments[0].text.includes('旧'));
});

test('重转文本为空时清空窗口内文本但不改结构', () => {
  const segments = [
    { index: 0, start: 0, end: 2, text: '旧0' },
    { index: 1, start: 2, end: 4, text: '旧1' }
  ];
  overlayText(segments, '', 0, 4);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, '');
  assert.equal(segments[1].text, '');
});

test('窗口外的分段不受影响', () => {
  const segments = [
    { index: 0, start: 0, end: 2, text: '窗外' },
    { index: 1, start: 2, end: 4, text: '窗内旧' }
  ];
  overlayText(segments, 'new', 2, 4);
  assert.equal(segments[0].text, '窗外');
  assert.ok(segments[1].text.length > 0);
});

test('重转临时输出以 .asr.json 结尾，旁挂不会覆盖它', () => {
  const tmp = retryTmpPath('/w/part-01.asr.json', 0);
  assert.equal(tmp, '/w/part-01.retry-0.asr.json');
  const side = sidecarPaths(tmp);
  assert.notEqual(side.slim, tmp);
  assert.notEqual(side.metrics, tmp);
});

/** 假转写器：按 --out 写出固定文本，省掉模型下载。 */
function fakeTranscriberSource(text) {
  return [
    "import { writeFileSync } from 'node:fs';",
    'const argv = process.argv.slice(2);',
    "const out = argv[argv.indexOf('--out') + 1];",
    `writeFileSync(out, JSON.stringify({ segments: [{ index: 0, start: 0, end: 4, text: ${JSON.stringify(text)} }] }, null, 2));`
  ].join('\n');
}

async function setupRetry(fakeText) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v2n-retry-'));
  const transcriber = path.join(dir, 'fake_transcribe.mjs');
  await writeFile(transcriber, fakeTranscriberSource(fakeText), 'utf8');
  const asrPath = path.join(dir, 'part-01.asr.json');
  await writeFile(asrPath, `${JSON.stringify({
    engine: 'faster-whisper',
    offset: 0,
    duration: 10,
    language: 'zh',
    segments: [
      { index: 0, start: 0, end: 4, text: '原文A。', avg_logprob: -1.5, no_speech_prob: 0.1, compression_ratio: 1.2, temperature: 0 },
      { index: 1, start: 6, end: 10, text: '原文B。', avg_logprob: -0.2, no_speech_prob: 0.1, compression_ratio: 1.2, temperature: 0 }
    ]
  }, null, 2)}\n`, 'utf8');
  const lowconfPath = path.join(dir, 'part-01.lowconf.json');
  await writeFile(lowconfPath, `${JSON.stringify({
    flagged: [{ start: 0, end: 4 }],
    flagged_count: 1,
    flagged_ratio: 0.25,
    needs_retry: true
  }, null, 2)}\n`, 'utf8');
  return { dir, transcriber, asrPath, lowconfPath };
}

test('实跑写盘：重转文本同时进 asr.json 与模型视图 slim，index/start/end 不变', async () => {
  const { dir, transcriber, asrPath, lowconfPath } = await setupRetry('重转后的新文本。');
  try {
    const summary = await runRetry({
      skillRoot,
      config: {},
      audio: path.join(dir, 'part-01.wav'),
      offset: 0,
      asrPath,
      lowconfPath,
      out: asrPath,
      transcriber
    });
    assert.equal(summary.windows.length, 1);
    assert.equal(summary.windows[0].ok, true);
    assert.equal(summary.retried_segments, 1);

    const asr = JSON.parse(await readFile(asrPath, 'utf8'));
    const slim = JSON.parse(await readFile(path.join(dir, 'part-01.asr.slim.json'), 'utf8'));
    const metrics = JSON.parse(await readFile(path.join(dir, 'part-01.asr.metrics.json'), 'utf8'));

    // 完整版与模型视图都拿到新文本 —— 只写 asr.json 的话 slim 会停在重转前
    assert.equal(asr.segments[0].text, '重转后的新文本。');
    assert.equal(slim.segments[0].text, '重转后的新文本。');
    // 结构不变量：index / start / end 一一对应
    assert.deepEqual(slim.segments.map((seg) => [seg.index, seg.start, seg.end]), [[0, 0, 4], [1, 6, 10]]);
    assert.deepEqual(asr.segments.map((seg) => [seg.index, seg.start, seg.end]), [[0, 0, 4], [1, 6, 10]]);
    // 重转窗口是 0–5，第二段（6–10）在窗外，不受影响
    assert.equal(asr.segments[1].text, '原文B。');
    assert.equal(slim.segments[1].text, '原文B。');
    // 指标旁挂也刷新了
    assert.equal(metrics.segments.length, 2);
    assert.equal(metrics.segments[0].avg_logprob, -1.5);
    // 临时输出与它的旁挂都清掉了
    const leftovers = (await readdir(dir)).filter((name) => name.includes('.retry-'));
    assert.deepEqual(leftovers, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('实跑写盘：重转结果为空时保留原文，不覆盖', async () => {
  const { dir, transcriber, asrPath, lowconfPath } = await setupRetry('');
  try {
    const summary = await runRetry({
      skillRoot,
      config: {},
      audio: path.join(dir, 'part-01.wav'),
      offset: 0,
      asrPath,
      lowconfPath,
      out: asrPath,
      transcriber
    });
    assert.equal(summary.windows[0].ok, false);
    assert.equal(summary.retried_segments, 0);
    const asr = JSON.parse(await readFile(asrPath, 'utf8'));
    assert.equal(asr.segments[0].text, '原文A。');
    assert.equal(asr.segments[1].text, '原文B。');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
