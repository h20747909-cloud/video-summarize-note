import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSubtitle, toSrt } from './parse_subtitle.mjs';

const SRT = `1
00:00:01,000 --> 00:00:04,500
第一句话内容

2
00:00:05,000 --> 00:00:09,250
第二句话，带标点

3
00:01:00,000 --> 00:01:02,000
第三句
`;

const VTT = `WEBVTT

00:00:01.000 --> 00:00:04.500
第一句话内容

00:00:05.000 --> 00:00:09.250 align:start
第二句话，带标点
`;

test('解析 SRT', () => {
  const segments = parseSubtitle(SRT);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].start, 1);
  assert.equal(segments[0].end, 4.5);
  assert.equal(segments[0].text, '第一句话内容');
  assert.equal(segments[2].start, 60);
});

test('解析 VTT 并忽略 cue 设置', () => {
  const segments = parseSubtitle(VTT);
  assert.equal(segments.length, 2);
  assert.equal(segments[1].text, '第二句话，带标点');
});

test('解析带 HTML 标签的字幕', () => {
  const segments = parseSubtitle('1\n00:00:01,000 --> 00:00:02,000\n<i>斜体</i>文本');
  assert.equal(segments[0].text, '斜体文本');
});

test('空输入返回空数组', () => {
  assert.deepEqual(parseSubtitle(''), []);
  assert.deepEqual(parseSubtitle('not a subtitle'), []);
});

test('toSrt 可回写并能被重新解析', () => {
  const original = parseSubtitle(SRT);
  const round = parseSubtitle(toSrt(original));
  assert.equal(round.length, original.length);
  assert.equal(round[0].text, original[0].text);
  assert.equal(round[1].start, original[1].start);
});

test('毫秒精度保留到三位', () => {
  const srt = toSrt([{ start: 1.234, end: 2.5, text: 'x' }]);
  assert.match(srt, /00:00:01,234 --> 00:00:02,500/);
});
