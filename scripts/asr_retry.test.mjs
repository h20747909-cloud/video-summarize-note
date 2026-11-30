import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeWindows, glossaryPrompt, overlayText } from './asr_retry.mjs';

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
