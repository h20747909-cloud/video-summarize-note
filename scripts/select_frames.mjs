#!/usr/bin/env node
/**
 * select_frames.mjs — 按模型选定的帧索引，从原视频重抽全分辨率帧。
 *
 * 候选帧是缩略图，进笔记的必须是原图，所以这一步回到原视频按时间戳精确抽取。
 * 输出文件名带时间戳，便于笔记里人工核对。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { mkdir, copyFile } from 'node:fs/promises';
import { parseArgs, requireArg, readJson, writeJson, run, round3 } from './lib.mjs';

export function formatFileStamp(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}m${String(s).padStart(2, '0')}s`;
}

async function main() {
  const args = parseArgs();
  const index = await readJson(path.resolve(requireArg(args, 'index')));
  const selection = await readJson(path.resolve(requireArg(args, 'selected')));
  const source = path.resolve(requireArg(args, 'source'));
  const outdir = path.resolve(requireArg(args, 'outdir'));
  const globalOffset = Number(args.offset || 0);

  await mkdir(outdir, { recursive: true });
  const picks = selection.selected || selection.images || [];
  const out = [];
  let n = 0;

  for (const pick of picks) {
    const frameIndex = pick.frame_index ?? pick.index;
    const frame = index.frames.find((f) => f.index === frameIndex);
    if (!frame) continue;
    // frames.json 里的 t 已经是视频全局时间，这里直接按绝对时间抽取
    const absT = round3((pick.t ?? frame.t) + globalOffset);
    n += 1;
    const name = `f_${String(n).padStart(3, '0')}_${formatFileStamp(absT)}.png`;
    const target = path.join(outdir, name);
    const res = await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', String(absT),
      '-i', source,
      '-frames:v', '1', '-q:v', '2',
      target
    ]);
    if (!res.ok) {
      process.stdout.write(`[SELECT] frame ${frameIndex} extract failed\n`);
      continue;
    }
    out.push({
      file: target,
      frame_index: frameIndex,
      t: absT,
      global_t: absT,
      caption: pick.caption || '',
      reason: pick.reason || ''
    });
  }

  const manifestPath = path.join(outdir, 'selected_frames.json');
  await writeJson(manifestPath, { source, count: out.length, frames: out });
  process.stdout.write(`[SELECT] extracted=${out.length} -> ${outdir}\n`);
}


function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
