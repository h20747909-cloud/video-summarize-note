import assert from 'node:assert/strict';
import test from 'node:test';
import { suggestSections } from './suggest_sections.mjs';

const cfg = { min_gap_seconds: 8, max_section_seconds: 600, min_section_seconds: 60 };

function seg(start, end, text) {
  return { start, end, text };
}

test('中间 30 秒静音应被识别为切点', () => {
  const segments = [
    seg(0, 10, '第一部分讲的是甲'),
    seg(40, 50, '第二部分讲的是乙')
  ];
  const result = suggestSections(segments, cfg);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].at, 10);
  assert.equal(result.candidates[0].evidence.gap_seconds, 30);
});

test('静音不足阈值不算切点', () => {
  const segments = [seg(0, 10, '甲'), seg(13, 20, '乙')];
  const result = suggestSections(segments, cfg);
  assert.equal(result.candidates.length, 0);
});

test('切点证据带前后文', () => {
  const segments = [seg(0, 10, '前面那句话'), seg(40, 50, '后面那句话')];
  const result = suggestSections(segments, cfg);
  assert.match(result.candidates[0].evidence.left_tail, /前面那句话/);
  assert.match(result.candidates[0].evidence.right_head, /后面那句话/);
});

test('章节覆盖 0 到结尾且不重叠', () => {
  const segments = [seg(0, 100, '甲'), seg(120, 200, '乙'), seg(300, 400, '丙')];
  const result = suggestSections(segments, cfg);
  assert.equal(result.sections[0].start, 0);
  assert.equal(result.sections[result.sections.length - 1].end, 400);
  for (let i = 1; i < result.sections.length; i += 1) {
    assert.ok(result.sections[i].start >= result.sections[i - 1].end);
  }
});

test('超长无停顿段会被强制切开', () => {
  const segments = [seg(0, 1500, '一口气讲了很久')];
  const result = suggestSections(segments, { ...cfg, max_section_seconds: 600 });
  assert.ok(result.sections.length >= 2);
  for (const section of result.sections) {
    assert.ok(section.duration <= 600.001, `section ${section.duration}s 超过上限`);
  }
});

test('空逐字稿不报错', () => {
  const result = suggestSections([], cfg);
  assert.deepEqual(result.sections, []);
});

test('分段乱序也能正确排序', () => {
  const segments = [seg(40, 50, '乙'), seg(0, 10, '甲')];
  const result = suggestSections(segments, cfg);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.sections[0].start, 0);
});
