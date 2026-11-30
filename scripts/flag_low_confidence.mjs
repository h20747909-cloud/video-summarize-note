#!/usr/bin/env node
/**
 * flag_low_confidence.mjs — 找出本地转写里可信度低的片段，交给二次重转。
 *
 * 背景：纠错原本靠「字幕轨 vs ASR」双路比对，但真实视频大多没有内嵌字幕轨，
 * 双路就只剩一路，纠错能力归零。本脚本给本地转写补一条**独立**的第二路：
 * faster-whisper 每个分段都带置信度信号（avg_logprob / no_speech_prob /
 * compression_ratio），低于阈值说明这一段大概率没听清 —— 对这些片段做二次重转
 * （带术语表热词 + 温度回退），比整段重跑便宜得多。
 *
 * 阈值沿用 faster-whisper 自己的温度回退判据，见 references/pipeline-config.json
 * 的 whisper.confidence 段。
 *
 * 用法：
 *   node scripts/flag_low_confidence.mjs --asr <part-NN.asr.json> --out <part-NN.lowconf.json>
 *   node scripts/flag_low_confidence.mjs --dir <artifacts/cut> --out <lowconf.json>   # 批量
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, round3, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';

export const DEFAULT_CONFIDENCE_CONFIG = {
  avg_logprob_threshold: -1.0,
  no_speech_prob_threshold: 0.6,
  compression_ratio_threshold: 2.4
};

export function evaluateSegment(segment, thresholds = DEFAULT_CONFIDENCE_CONFIG) {
  const reasons = [];
  const logprob = Number(segment.avg_logprob);
  const noSpeech = Number(segment.no_speech_prob);
  const ratio = Number(segment.compression_ratio);

  if (Number.isFinite(logprob) && logprob < thresholds.avg_logprob_threshold) {
    reasons.push(`avg_logprob=${logprob} < ${thresholds.avg_logprob_threshold}`);
  }
  if (Number.isFinite(noSpeech) && noSpeech > thresholds.no_speech_prob_threshold) {
    reasons.push(`no_speech_prob=${noSpeech} > ${thresholds.no_speech_prob_threshold}`);
  }
  if (Number.isFinite(ratio) && ratio > thresholds.compression_ratio_threshold) {
    reasons.push(`compression_ratio=${ratio} > ${thresholds.compression_ratio_threshold}`);
  }
  return reasons;
}

export function flagLowConfidence(asr, thresholds = DEFAULT_CONFIDENCE_CONFIG) {
  const segments = asr.segments || [];
  const flagged = [];
  for (const segment of segments) {
    const reasons = evaluateSegment(segment, thresholds);
    if (reasons.length) {
      flagged.push({
        index: segment.index,
        start: round3(segment.start),
        end: round3(segment.end),
        text: String(segment.text || '').slice(0, 120),
        reasons,
        metrics: {
          avg_logprob: segment.avg_logprob ?? null,
          no_speech_prob: segment.no_speech_prob ?? null,
          compression_ratio: segment.compression_ratio ?? null
        }
      });
    }
  }
  const flaggedChars = flagged.reduce((sum, item) => sum + String(item.text || '').length, 0);
  const totalChars = segments.reduce((sum, item) => sum + String(item.text || '').length, 0);
  return {
    source: asr.audio || null,
    offset: asr.offset ?? 0,
    engine: asr.engine || 'faster-whisper',
    segment_count: segments.length,
    flagged_count: flagged.length,
    flagged_ratio: segments.length ? round3(flagged.length / segments.length) : 0,
    flagged_chars: flaggedChars,
    total_chars: totalChars,
    thresholds,
    flagged,
    needs_retry: flagged.length > 0
  };
}

async function main() {
  const args = parseArgs();
  const config = await loadConfig(skillRootFrom(import.meta.url));
  const thresholds = { ...DEFAULT_CONFIDENCE_CONFIG, ...((config.whisper || {}).confidence || {}) };
  const out = path.resolve(requireArg(args, 'out'));

  const payloads = [];
  if (args.dir) {
    const dir = path.resolve(String(args.dir));
    const files = (await readdir(dir)).filter((f) => /^part-\d+\.asr\.json$/.test(f)).sort();
    for (const file of files) {
      payloads.push({ file: path.join(dir, file), asr: await readJson(path.join(dir, file)) });
    }
  } else {
    const asrPath = path.resolve(requireArg(args, 'asr'));
    payloads.push({ file: asrPath, asr: await readJson(asrPath) });
  }

  const parts = payloads.map((item) => ({
    file: item.file,
    ...flagLowConfidence(item.asr, thresholds)
  }));
  const totalFlagged = parts.reduce((sum, item) => sum + item.flagged_count, 0);
  const totalSegments = parts.reduce((sum, item) => sum + item.segment_count, 0);

  const result = {
    thresholds,
    part_count: parts.length,
    segment_count: totalSegments,
    flagged_count: totalFlagged,
    flagged_ratio: totalSegments ? round3(totalFlagged / totalSegments) : 0,
    needs_retry: totalFlagged > 0,
    parts
  };
  await writeJson(out, result);
  process.stdout.write(
    `[LOWCONF] segments=${totalSegments} flagged=${totalFlagged} ratio=${result.flagged_ratio} ` +
    `needs_retry=${result.needs_retry} -> ${out}\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
