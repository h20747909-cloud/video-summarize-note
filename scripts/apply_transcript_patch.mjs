#!/usr/bin/env node
/**
 * apply_transcript_patch.mjs — 将模型输出的增量纠错 Patch 合并回 part-NN.asr.json，产出 part-NN.transcript.json。
 *
 * 作用：模型无需把几百句逐字稿全文重写一遍，只需输出需要修改的 `[{ index, text, source?, note? }]`，
 *       由本脚本保证 index / start / end 与原分段严格一一对应，大幅节省输出 token。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, requireArg, readJson, writeJson, sameFile } from './lib.mjs';

export function applyTranscriptPatch(asrPayload, patchPayload = {}) {
  const defaultSource = patchPayload.default_source || 'asr';
  const patchList = Array.isArray(patchPayload)
    ? patchPayload
    : (Array.isArray(patchPayload.patches) ? patchPayload.patches : []);
  const byIndex = new Map();
  for (const item of patchList) {
    if (item && item.index !== undefined && item.index !== null) {
      byIndex.set(Number(item.index), item);
    }
  }

  let patchedCount = 0;
  const segments = (asrPayload.segments || []).map((seg) => {
    const patch = byIndex.get(Number(seg.index));
    if (!patch) {
      return {
        index: seg.index,
        start: seg.start,
        end: seg.end,
        text: seg.text,
        speaker: seg.speaker ?? null,
        source: seg.source || defaultSource
      };
    }
    patchedCount += 1;
    const out = {
      index: seg.index,
      start: seg.start,
      end: seg.end,
      text: patch.text !== undefined ? String(patch.text) : seg.text,
      speaker: patch.speaker !== undefined ? patch.speaker : (seg.speaker ?? null),
      source: patch.source || 'corrected'
    };
    if (patch.note) out.note = String(patch.note);
    return out;
  });

  return {
    transcript: {
      source: patchPayload.source || asrPayload.source || 'asr',
      engine: asrPayload.engine || 'faster-whisper',
      offset: asrPayload.offset ?? 0,
      duration: asrPayload.duration ?? null,
      language: asrPayload.language ?? null,
      segments
    },
    patchedCount,
    totalCount: segments.length
  };
}

async function main() {
  const args = parseArgs();
  const asrPath = path.resolve(requireArg(args, 'asr'));
  const patchPath = path.resolve(requireArg(args, 'patch'));
  const outPath = path.resolve(requireArg(args, 'out'));

  const asrPayload = await readJson(asrPath);
  const patchPayload = await readJson(patchPath);
  const { transcript, patchedCount, totalCount } = applyTranscriptPatch(asrPayload, patchPayload);
  await writeJson(outPath, transcript);
  process.stdout.write(`[PATCH] applied=${patchedCount}/${totalCount} -> ${outPath}\n`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
