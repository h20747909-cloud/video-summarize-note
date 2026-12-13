import assert from 'node:assert/strict';
import test from 'node:test';
import { applyTranscriptPatch } from './apply_transcript_patch.mjs';
import { buildCompactText, sidecarPaths } from './asr_transcribe.mjs';

test('applyTranscriptPatch 只改命中 index，其余保持原时间轴与默认 source', () => {
  const asr = {
    language: 'zh',
    offset: 0,
    duration: 12,
    segments: [
      { index: 0, start: 0, end: 4, text: '大家好' },
      { index: 1, start: 4, end: 8, text: '今天讲大漠型' },
      { index: 2, start: 8, end: 12, text: '谢谢观看' }
    ]
  };
  const patch = {
    default_source: 'asr',
    patches: [
      { index: 1, text: '今天讲大模型', source: 'corrected', note: '同音字修正' }
    ]
  };
  const { transcript, patchedCount, totalCount } = applyTranscriptPatch(asr, patch);
  assert.equal(patchedCount, 1);
  assert.equal(totalCount, 3);
  assert.equal(transcript.segments[0].text, '大家好');
  assert.equal(transcript.segments[0].source, 'asr');
  assert.equal(transcript.segments[1].text, '今天讲大模型');
  assert.equal(transcript.segments[1].source, 'corrected');
  assert.equal(transcript.segments[1].note, '同音字修正');
  assert.equal(transcript.segments[2].start, 8);
});

test('buildCompactText 生成紧凑行格式并包含 sidecar txt 路径', () => {
  const side = sidecarPaths('/tmp/part-01.asr.json');
  assert.equal(side.txt, '/tmp/part-01.asr.txt');
  const txt = buildCompactText({
    language: 'zh',
    offset: 0,
    duration: 10,
    segments: [{ index: 0, start: 0.5, end: 3.2, text: '第一行\n换行' }]
  });
  assert.match(txt, /# lang=zh/);
  assert.match(txt, /0\|0\.5-3\.2\|第一行 换行/);
});
