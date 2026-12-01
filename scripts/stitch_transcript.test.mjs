import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assembleParagraphs, applyEmphasis, dedupeSegments, liftQuotes, mergeSections,
  renderTranscript, sameTopic
} from './stitch_transcript.mjs';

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

test('同一话题的标题判定', () => {
  assert.equal(sameTopic('谁在为低工资买单', '谁在为低工资买单'), true);
  assert.equal(sameTopic('福特的流水线', '福特的流水线为什么留不住人'), true);
  assert.equal(sameTopic('谁在为低工资买单', '福特的流水线'), false);
  assert.equal(sameTopic('', '福特的流水线'), false);
});

test('跨段同话题的小节合成一个', () => {
  const merged = mergeSections([
    { part_id: 'p1', title: '谁在为低工资买单', start: 0, end: 140 },
    { part_id: 'p2', title: '谁在为低工资买单', start: 140, end: 300 }
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].start, 0);
  assert.equal(merged[0].end, 300);
});

test('跨段不同话题的小节不会互相吞掉', () => {
  const merged = mergeSections([
    { part_id: 'p1', title: '谁在为低工资买单', start: 0, end: 140 },
    { part_id: 'p2', title: '福特的流水线为什么留不住人', start: 130, end: 300 }
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[1].start, 140, '重叠区归前一小节，后一小节从重叠结束处开始');
  assert.equal(merged[1].end, 300);
});

test('小节按时间排序，标题相同的相邻小节合并', () => {
  const merged = mergeSections([
    { part_id: 'p1', title: 'B 话题', start: 100, end: 200 },
    { part_id: 'p1', title: 'A 话题', start: 0, end: 100 }
  ]);
  assert.deepEqual(merged.map((s) => s.title), ['A 话题', 'B 话题']);
});

test('成段：句子按标点拼成段落，带起始时间戳', () => {
  const segments = [
    { start: 0, end: 3, text: '第一句。' },
    { start: 3, end: 6, text: '第二句。' },
    { start: 6, end: 9, text: '第三句。' }
  ];
  const paragraphs = assembleParagraphs(segments, { max_chars: 260, min_chars: 40, gap_seconds: 1.5 });
  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].t, 0);
  assert.equal(paragraphs[0].text, '第一句。第二句。第三句。');
});

test('成段：静默超过阈值就断段', () => {
  const segments = [
    { start: 0, end: 3, text: '第一句。' },
    { start: 20, end: 23, text: '停顿之后的一句。' }
  ];
  const paragraphs = assembleParagraphs(segments, { max_chars: 260, min_chars: 10, gap_seconds: 1.5 });
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[1].t, 20);
});

test('成段：太碎的句子先攒着', () => {
  const segments = [
    { start: 0, end: 1, text: '嗯。' },
    { start: 1, end: 4, text: '这是一句完整的话。' }
  ];
  const paragraphs = assembleParagraphs(segments, { max_chars: 260, min_chars: 40, gap_seconds: 1.5 });
  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].text, '嗯。这是一句完整的话。');
});

test('金句从段落里摘出来成引用块', () => {
  const paragraphs = [{ t: 0, end: 10, text: '前面一句。金句在这里。后面一句。', sources: ['asr'] }];
  const items = liftQuotes(paragraphs, [{ text: '金句在这里。', t: 5 }]);
  assert.equal(items.length, 3);
  assert.equal(items[0].kind, 'paragraph');
  assert.equal(items[0].text, '前面一句。');
  assert.equal(items[1].kind, 'quote');
  assert.equal(items[1].text, '金句在这里。');
  assert.equal(items[2].text, '后面一句。');
});

test('找不到的金句单独成引用块，不丢内容', () => {
  const paragraphs = [{ t: 0, end: 10, text: '一段普通正文。', sources: ['asr'] }];
  const items = liftQuotes(paragraphs, [{ text: '逐字稿里没有的金句。', t: 5 }]);
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, 'paragraph');
  assert.equal(items[1].kind, 'quote');
});

test('加粗只命中一次，命中不了就不改', () => {
  const hit = applyEmphasis('这是一句值得加粗的原文。', [{ text: '值得加粗' }]);
  assert.equal(hit.text, '这是一句**值得加粗**的原文。');
  assert.equal(hit.hits, 1);
  const miss = applyEmphasis('普通正文。', [{ text: '不存在' }]);
  assert.equal(miss.text, '普通正文。');
  assert.equal(miss.hits, 0);
});

test('文字稿渲染：小节标题带时间范围，段落带时间戳与来源标记', () => {
  const md = renderTranscript({
    title: '测试视频',
    sections: [{ id: 'sec-01', title: '谁在为低工资买单', start: 0, end: 142.5, gaps: [], emphasis: [] }],
    itemsBySection: [[
      { kind: 'paragraph', text: '这是一段正文。', t: 12, sources: ['asr'], speaker: null },
      { kind: 'paragraph', text: '这一段来自字幕。', t: 40, sources: ['subtitle'], speaker: null }
    ]],
    meta: { source: 'v.mp4', duration: 142.5, part_count: 1 }
  });
  assert.match(md, /^# 测试视频/m);
  assert.match(md, /## 谁在为低工资买单（00:00–02:22）/);
  assert.match(md, /`\[00:12\]` 这是一段正文。/);
  assert.match(md, /`\[00:40\]` 这一段来自字幕。\s*〔字幕〕/);
});

test('文字稿渲染：确认缺料的位置标成转写断点', () => {
  const md = renderTranscript({
    title: '测试视频',
    sections: [{
      id: 'sec-01', title: '有缺口的一节', start: 0, end: 100,
      gaps: [{ at: 30, note: '这里没转写出内容' }], emphasis: []
    }],
    itemsBySection: [[
      { kind: 'paragraph', text: '缺口之前的正文。', t: 10, sources: ['asr'], speaker: null },
      { kind: 'paragraph', text: '缺口之后的正文。', t: 50, sources: ['asr'], speaker: null }
    ]],
    meta: {}
  });
  assert.match(md, /> \*\*转写断点\*\*　这里没转写出内容/);
  assert.ok(md.indexOf('转写断点') < md.indexOf('缺口之后的正文'), '断点标记应出现在缺口之后的正文之前');
});

test('文字稿渲染：说话人变化时标一次', () => {
  const md = renderTranscript({
    title: '测试视频',
    sections: [{ id: 'sec-01', title: '多人对话', start: 0, end: 100, gaps: [], emphasis: [] }],
    itemsBySection: [[
      { kind: 'paragraph', text: '甲说的话。', t: 10, sources: ['asr'], speaker: 'S1' },
      { kind: 'paragraph', text: '还是甲。', t: 20, sources: ['asr'], speaker: 'S1' },
      { kind: 'paragraph', text: '乙说的话。', t: 30, sources: ['asr'], speaker: 'S2' }
    ]],
    meta: {}
  });
  assert.match(md, /\*\*S1\*\*： 甲说的话。/);
  assert.ok(!md.includes('还是甲。**'), '同一说话人不重复标注');
  assert.match(md, /\*\*S2\*\*： 乙说的话。/);
});
