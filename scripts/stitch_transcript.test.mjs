import assert from 'node:assert/strict';
import test from 'node:test';
import { dedupeSegments } from './stitch_transcript.mjs';

test('重叠区的重复分段被丢弃', () => {
  const parts = [
    {
      part_id: 'part-01',
      start: 0,
      end: 420,
      segments: [
        { start: 0, end: 3, text: '第一段的开头。' },
        { start: 417, end: 420, text: '第一段的结尾。' }
      ]
    },
    {
      part_id: 'part-02',
      start: 390,
      end: 810,
      segments: [
        { start: 390, end: 393, text: '第一段的结尾。' },
        { start: 393, end: 396, text: '重复内容' },
        { start: 421, end: 424, text: '第二段的新内容。' }
      ]
    }
  ];
  const result = dedupeSegments(parts);
  const texts = result.segments.map((s) => s.text);
  assert.deepEqual(texts, ['第一段的开头。', '第一段的结尾。', '第二段的新内容。']);
});

test('边界句子未结句时标记 needs_join', () => {
  const parts = [
    {
      part_id: 'part-01',
      start: 0,
      end: 420,
      segments: [{ start: 417, end: 420, text: '接下来我们看第二个部分' }]
    },
    {
      part_id: 'part-02',
      start: 390,
      end: 810,
      segments: [{ start: 421, end: 424, text: '第二个部分讲的是缓存策略。' }]
    }
  ];
  const result = dedupeSegments(parts);
  assert.equal(result.boundaries.length, 1);
  assert.equal(result.boundaries[0].needs_join, true);
  assert.equal(result.boundaries[0].between[0], 'part-01');
});

test('边界句子完整时不需要拼接', () => {
  const parts = [
    {
      part_id: 'part-01',
      start: 0,
      end: 420,
      segments: [{ start: 417, end: 420, text: '第一部分到此结束。' }]
    },
    {
      part_id: 'part-02',
      start: 390,
      end: 810,
      segments: [{ start: 421, end: 424, text: '下面讲第二部分。' }]
    }
  ];
  const result = dedupeSegments(parts);
  assert.equal(result.boundaries[0].needs_join, false);
});

test('单段视频不产生边界记录', () => {
  const parts = [{ part_id: 'part-01', start: 0, end: 60, segments: [{ start: 0, end: 3, text: 'x' }] }];
  const result = dedupeSegments(parts);
  assert.equal(result.boundaries.length, 0);
  assert.equal(result.segments.length, 1);
});
