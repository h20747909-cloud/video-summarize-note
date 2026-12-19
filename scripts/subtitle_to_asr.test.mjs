import assert from 'node:assert/strict';
import test from 'node:test';
import { convertSubtitleTrack, buildSlim, buildCompactText, sidecarPaths } from './subtitle_to_asr.mjs';

test('字幕切片转 asr 形状：用 global_start/global_end，index 连续', () => {
  const track = {
    language: 'zh',
    per_part: {
      'part-01': [
        { index: 0, start: 0.5, end: 2.5, global_start: 100.5, global_end: 102.5, text: '第一句' },
        { index: 1, start: 3, end: 5, global_start: 103, global_end: 105, text: '第二句' }
      ]
    }
  };
  const payload = convertSubtitleTrack({ track, part: 'part-01', offset: 100 });
  assert.equal(payload.source, 'subtitle');
  assert.equal(payload.language, 'zh');
  assert.equal(payload.segments.length, 2);
  assert.deepEqual(payload.segments[0], { index: 0, start: 100.5, end: 102.5, text: '第一句' });
  assert.equal(payload.segments[1].index, 1);
  assert.equal(payload.duration, 105);
});

test('没有 global 字段时用 offset + 相对时间，空文本片段被丢弃', () => {
  const track = { per_part: { 'part-02': [{ start: 1, end: 3, text: 'a' }, { start: 4, end: 5, text: '  ' }] } };
  const payload = convertSubtitleTrack({ track, part: 'part-02', offset: 50, duration: 60 });
  assert.equal(payload.segments.length, 1);
  assert.equal(payload.segments[0].start, 51);
  assert.equal(payload.segments[0].end, 53);
  assert.equal(payload.duration, 60);
});

test('slim / 文本视图 / 旁挂路径与 asr_transcribe 口径一致', () => {
  const payload = {
    source: 'subtitle', engine: 'subtitle', offset: 0, duration: 10, language: 'zh',
    segments: [{ index: 0, start: 0, end: 2, text: 'hello' }]
  };
  assert.deepEqual(buildSlim(payload).segments[0], { index: 0, start: 0, end: 2, text: 'hello' });
  assert.match(buildCompactText(payload), /0\|0-2\|hello/);
  const side = sidecarPaths('/tmp/part-01.asr.json');
  assert.equal(side.slim, '/tmp/part-01.asr.slim.json');
  assert.equal(side.txt, '/tmp/part-01.asr.txt');
});
