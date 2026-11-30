import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateSegment, flagLowConfidence, DEFAULT_CONFIDENCE_CONFIG } from './flag_low_confidence.mjs';

test('置信度达标的分段不标记', () => {
  const reasons = evaluateSegment({
    avg_logprob: -0.19,
    no_speech_prob: 0.01,
    compression_ratio: 1.4
  });
  assert.deepEqual(reasons, []);
});

test('avg_logprob 低于阈值被标记', () => {
  const reasons = evaluateSegment({ avg_logprob: -1.8, no_speech_prob: 0.01, compression_ratio: 1.2 });
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /avg_logprob/);
});

test('no_speech_prob 高于阈值被标记', () => {
  const reasons = evaluateSegment({ avg_logprob: -0.3, no_speech_prob: 0.9, compression_ratio: 1.2 });
  assert.match(reasons[0], /no_speech_prob/);
});

test('compression_ratio 高于阈值被标记', () => {
  const reasons = evaluateSegment({ avg_logprob: -0.3, no_speech_prob: 0.01, compression_ratio: 3.1 });
  assert.match(reasons[0], /compression_ratio/);
});

test('缺失置信度字段的分段不误报', () => {
  assert.deepEqual(evaluateSegment({ text: '没有置信度字段' }), []);
});

test('flagLowConfidence 汇总标记比例并保留时间戳', () => {
  const asr = {
    audio: 'a.wav',
    offset: 390,
    segments: [
      { index: 0, start: 390, end: 392, text: '清楚的一段', avg_logprob: -0.2, no_speech_prob: 0.01, compression_ratio: 1.3 },
      { index: 1, start: 392, end: 394, text: '糊的一段', avg_logprob: -1.9, no_speech_prob: 0.7, compression_ratio: 2.9 }
    ]
  };
  const result = flagLowConfidence(asr);
  assert.equal(result.segment_count, 2);
  assert.equal(result.flagged_count, 1);
  assert.equal(result.flagged_ratio, 0.5);
  assert.equal(result.needs_retry, true);
  assert.equal(result.flagged[0].index, 1);
  assert.equal(result.flagged[0].start, 392);
  assert.equal(result.flagged[0].reasons.length, 3);
});

test('全部达标时 needs_retry 为 false', () => {
  const asr = {
    segments: [
      { index: 0, start: 0, end: 1, text: '好', avg_logprob: -0.1, no_speech_prob: 0, compression_ratio: 1.1 }
    ]
  };
  const result = flagLowConfidence(asr);
  assert.equal(result.needs_retry, false);
  assert.equal(result.flagged_count, 0);
});

test('阈值可配置', () => {
  const strict = { ...DEFAULT_CONFIDENCE_CONFIG, avg_logprob_threshold: 0 };
  const reasons = evaluateSegment({ avg_logprob: -0.2, no_speech_prob: 0, compression_ratio: 1 }, strict);
  assert.equal(reasons.length, 1);
});
