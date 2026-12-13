import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alignTranscripts, similarity, levenshtein, diffChars, buildNormalized
} from './align_transcripts.mjs';

test('levenshtein 基本正确', () => {
  assert.equal(levenshtein('abc', 'abc'), 0);
  assert.equal(levenshtein('abc', 'abd'), 1);
  assert.equal(levenshtein('', 'abc'), 3);
});

test('similarity 对完全一致的文本返回 1', () => {
  assert.equal(similarity('你好世界', '你好世界'), 1);
});

test('similarity 忽略标点与空格差异', () => {
  assert.equal(similarity('你好，世界', '你好世界'), 1);
});

test('字级差分能定位差异位置', () => {
  const ops = diffChars('abcdef', 'abcxef');
  const diff = ops.filter((op) => op.type !== 'equal');
  assert.equal(diff.length, 1);
  assert.equal(diff[0].aStart, 3);
  assert.equal(diff[0].bStart, 3);
});

test('buildNormalized 保留字符到分段的映射', () => {
  const { text, owner } = buildNormalized([
    { index: 0, text: '你好' },
    { index: 1, text: '世界' }
  ]);
  assert.equal(text, '你好世界');
  assert.deepEqual(owner, [0, 0, 1, 1]);
});

test('错别字被识别为 mismatch', () => {
  const asr = [{ start: 3, end: 6, text: '它分成三个层次' }];
  const sub = [{ start: 3, end: 6, text: '它分成三层次', global_start: 3, global_end: 6 }];
  const result = alignTranscripts(asr, sub, { threshold: 0.95 });
  assert.equal(result.stats.mismatch, 1);
  assert.equal(result.conflicts[0].kind, 'mismatch');
  assert.equal(result.conflicts[0].asr_text, '它分成三个层次');
  assert.equal(result.conflicts[0].subtitle_text, '它分成三层次');
});

test('16 字错 1 字（级->布）也能抓出来', () => {
  const asr = [{ start: 0, end: 16, text: '缓存策略分为本地缓存和分级式缓存' }];
  const sub = [{ start: 0, end: 16, text: '缓存策略分为本地缓存和分布式缓存', global_start: 0, global_end: 16 }];
  const result = alignTranscripts(asr, sub);
  assert.equal(result.stats.mismatch, 1);
  assert.equal(result.conflicts[0].asr_text, '缓存策略分为本地缓存和分级式缓存');
  assert.equal(result.conflicts[0].subtitle_text, '缓存策略分为本地缓存和分布式缓存');
});

test('完全一致时没有冲突', () => {
  const asr = [
    { start: 0, end: 3, text: '今天我们来聊聊依赖注入' },
    { start: 3, end: 6, text: '它分成三个层次' }
  ];
  const sub = [
    { start: 0, end: 3, text: '今天我们来聊聊依赖注入', global_start: 0, global_end: 3 },
    { start: 3, end: 6, text: '它分成三个层次', global_start: 3, global_end: 6 }
  ];
  const result = alignTranscripts(asr, sub);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.stats.matched, 1);
});

test('粒度不同也能正确配对：ASR 切成三段，字幕是一整句', () => {
  const asr = [
    { index: 0, start: 0, end: 3, text: '控制反' },
    { index: 1, start: 3, end: 6, text: '转的核心思想' },
    { index: 2, start: 6, end: 9, text: '在于依赖不由自己创建' }
  ];
  const sub = [
    { index: 0, start: 0, end: 9, text: '控制反转的核心思想在于依赖不由自己创建', global_start: 0, global_end: 9 }
  ];
  const result = alignTranscripts(asr, sub);
  assert.equal(result.conflicts.length, 0, '粒度不同不应产生假冲突');
  assert.equal(result.stats.mismatch, 0);
});

test('字幕多出一句 -> sub_only', () => {
  const asr = [
    { index: 0, start: 0, end: 3, text: '今天讲依赖注入' },
    { index: 1, start: 6, end: 9, text: '下面看缓存策略' }
  ];
  const sub = [
    { index: 0, start: 0, end: 3, text: '今天讲依赖注入', global_start: 0, global_end: 3 },
    { index: 1, start: 3, end: 6, text: '这里插一句广告', global_start: 3, global_end: 6 },
    { index: 2, start: 6, end: 9, text: '下面看缓存策略', global_start: 6, global_end: 9 }
  ];
  const result = alignTranscripts(asr, sub);
  assert.equal(result.stats.sub_only, 1);
  assert.equal(result.conflicts[0].kind, 'sub_only');
  assert.equal(result.conflicts[0].subtitle_text, '这里插一句广告');
});

test('ASR 多出一句 -> asr_only', () => {
  const asr = [
    { index: 0, start: 0, end: 3, text: '今天讲依赖注入' },
    { index: 1, start: 3, end: 6, text: '这里插一句广告' },
    { index: 2, start: 6, end: 9, text: '下面看缓存策略' }
  ];
  const sub = [
    { index: 0, start: 0, end: 3, text: '今天讲依赖注入', global_start: 0, global_end: 3 },
    { index: 1, start: 6, end: 9, text: '下面看缓存策略', global_start: 6, global_end: 9 }
  ];
  const result = alignTranscripts(asr, sub);
  assert.equal(result.stats.asr_only, 1);
  assert.equal(result.conflicts[0].kind, 'asr_only');
});

test('冲突携带具体分段，便于模型定位与修正', () => {
  const asr = [
    { index: 0, start: 0, end: 8, text: '缓存策略分为本地缓存和分级式缓存' },
    { index: 1, start: 8, end: 14, text: '两级缓存是常见组合' }
  ];
  const sub = [
    { index: 0, start: 0, end: 8, text: '缓存策略分为本地缓存和分布式缓存', global_start: 0, global_end: 8 }
  ];
  const result = alignTranscripts(asr, sub);
  const conflict = result.conflicts.find((c) => c.kind === 'mismatch');
  assert.ok(conflict, '应有一个 mismatch 冲突');
  assert.equal(conflict.asr_segments[0].index, 0);
  assert.equal(conflict.asr_segments[0].start, 0);
  assert.equal(conflict.subtitle_segments[0].index, 0);
});

test('冲突按时间顺序输出', () => {
  const asr = [
    { index: 0, start: 0, end: 4, text: '第一处写错了内容' },
    { index: 1, start: 10, end: 14, text: '第二处也写错了' }
  ];
  const sub = [
    { index: 0, start: 0, end: 4, text: '第一处写对内容', global_start: 0, global_end: 4 },
    { index: 1, start: 10, end: 14, text: '第二处也写错了', global_start: 10, global_end: 14 }
  ];
  const result = alignTranscripts(asr, sub);
  const starts = result.conflicts.map((c) => c.start);
  assert.deepEqual(starts, [...starts].sort((x, y) => x - y));
});
