#!/usr/bin/env node
/**
 * extract_frames.mjs — 生成候选帧、感知去重、产出拼版（contact sheet）。
 *
 * 三路信号：
 *   1. 场景切换帧（slide / 界面切换）
 *   2. 固定间隔帧（兜底，保证长视频有均匀覆盖）
 *   3. 二者合并后按 dHash 感知去重
 *
 * 产出：
 *   <outdir>/c_%05d.png       候选帧（按时间升序编号）
 *   <outdir>/frames.json      帧索引 { file, t, kind }
 *   <outdir>/sheets/sheet_%02d.png  拼版图
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { mkdir, readdir, rm, copyFile } from 'node:fs/promises';
import {
  parseArgs, requireArg, run, runBuffer, writeJson, round3, loadConfig, skillRootFrom
} from './lib.mjs';
import { withCpuLock } from './resource_lock.mjs';

/**
 * 抽候选帧。
 *
 * 两个针对小服务器（1 核 / 3GB）的开关：
 *   - candidateWidth：候选帧存小图（默认 320 宽）。候选只用来拼版给人看，
 *     最终入选图会回到原视频按绝对时间重抽全分辨率，所以存小图不损质量，
 *     但磁盘、编码 CPU、拼版内存都省一大截。
 *   - skipKeyframes：场景检测只解码关键帧。整段解码 1080p 在单核上是几十分钟的活，
 *     而场景切换本来就几乎都发生在关键帧上 —— 这是单核机器上唯一跑得动的做法。
 */
async function sceneFrames(media, start, end, outdir, threshold, timeBase, options = {}) {
  const { candidateWidth = 0, skipKeyframes = false } = options;
  const metaPath = path.join(outdir, 'scenes.txt');
  // ffmpeg 的 filter 参数里路径不能带盘符冒号（Windows 的 C:\... 会被当成 filter 选项分隔符），
  // 所以用 cwd 切到输出目录 + 相对文件名。
  const filter = [
    candidateWidth ? `scale=${candidateWidth}:-2` : null,
    `select='gt(scene,${threshold})'`,
    'metadata=print:file=scenes.txt'
  ].filter(Boolean).join(',');
  const inputArgs = skipKeyframes ? ['-skip_frame', 'nokey'] : [];
  const res = await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', String(start), '-to', String(end),
    ...inputArgs,
    '-i', media,
    '-vf', filter,
    '-vsync', 'vfr', '-q:v', '3',
    's_%05d.png'
  ], { cwd: outdir });
  const times = [];
  if (res.ok) {
    const { readFile } = await import('node:fs/promises');
    let text = '';
    try { text = await readFile(metaPath, 'utf8'); } catch { /* none */ }
    for (const m of text.matchAll(/pts_time:([0-9.]+)/g)) {
      times.push(round3(timeBase + Number(m[1])));
    }
  }
  const files = (await readdir(outdir)).filter((f) => /^s_\d{5}\.png$/.test(f)).sort();
  return files.map((file, i) => ({ file: path.join(outdir, file), t: times[i] ?? round3(timeBase + i), kind: 'scene_change' }));
}

async function periodicFrames(media, start, end, outdir, interval, timeBase, options = {}) {
  const { candidateWidth = 0 } = options;
  const pattern = path.join(outdir, 'f_%05d.png');
  const filter = candidateWidth ? `fps=1/${interval},scale=${candidateWidth}:-2` : `fps=1/${interval}`;
  const res = await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', String(start), '-to', String(end),
    '-i', media,
    '-vf', filter,
    '-q:v', '3',
    pattern
  ]);
  if (!res.ok) return [];
  const files = (await readdir(outdir)).filter((f) => /^f_\d{5}\.png$/.test(f)).sort();
  return files.map((file, i) => ({ file: path.join(outdir, file), t: round3(timeBase + i * interval), kind: 'periodic' }));
}

function hashFromGray(buf, offset) {
  let hash = 0n;
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const i = offset + y * 9 + x;
      hash = (hash << 1n) | (buf[i] > buf[i + 1] ? 1n : 0n);
    }
  }
  return hash;
}

export async function dhash(filePath) {
  const res = await runBuffer('ffmpeg', [
    '-v', 'error', '-i', filePath,
    '-vf', 'scale=9:8,format=gray', '-f', 'rawvideo', '-'
  ]);
  if (!res.ok || res.stdout.length < 72) return null;
  return hashFromGray(res.stdout, 0);
}

/**
 * 批量算 dHash：一次 ffmpeg 处理整个序列。
 * 逐帧调 ffmpeg 时每帧一次进程启动，实测 1080x1920 的 420 秒段要几分钟；
 * 改成一次调用后降到秒级。
 */
export async function dhashBatch(seqDir, count) {
  if (!count) return [];
  const res = await runBuffer('ffmpeg', [
    '-v', 'error', '-i', path.join(seqDir, '%06d.png'),
    '-vf', 'scale=9:8,format=gray', '-f', 'rawvideo', '-'
  ], { cwd: seqDir });
  if (!res.ok) return [];
  const buf = res.stdout;
  const hashes = [];
  for (let i = 0; i < count && (i + 1) * 72 <= buf.length; i += 1) {
    hashes.push(hashFromGray(buf, i * 72));
  }
  return hashes;
}

export function hamming(a, b) {
  let x = a ^ b;
  let count = 0;
  while (x) { count += Number(x & 1n); x >>= 1n; }
  return count;
}

async function buildSheets(frames, outdir, cols, rows, tileWidth) {
  const sheetDir = path.join(outdir, 'sheets');
  const seqDir = path.join(outdir, '_seq');
  await mkdir(sheetDir, { recursive: true });
  await rm(seqDir, { recursive: true, force: true });
  await mkdir(seqDir, { recursive: true });

  const perSheet = cols * rows;
  for (let i = 0; i < frames.length; i += 1) {
    const target = path.join(seqDir, `${String(i + 1).padStart(6, '0')}.png`);
    await copyFile(frames[i].file, target);
  }

  const sheets = [];
  const total = Math.ceil(frames.length / perSheet) || 0;
  for (let s = 0; s < total; s += 1) {
    const out = path.join(sheetDir, `sheet_${String(s + 1).padStart(2, '0')}.png`);
    await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', path.join(seqDir, '%06d.png'),
      '-vf', `scale=${tileWidth}:-1,tile=${cols}x${rows}:margin=6:padding=4`,
      '-vsync', '0', '-q:v', '3',
      out
    ]);
    sheets.push(out);
  }
  await rm(seqDir, { recursive: true, force: true });
  return sheets;
}

async function main() {
  const args = parseArgs();
  const media = path.resolve(requireArg(args, 'input'));
  const start = Number(args.start || 0);
  const end = Number(args.end || 0);
  const outdir = path.resolve(requireArg(args, 'outdir'));
  const config = await loadConfig(skillRootFrom(import.meta.url));
  const cfg = config.frames || {};
  const minInterval = Number(cfg.min_interval_seconds ?? cfg.interval_seconds ?? 45);
  const maxCandidates = Number(cfg.max_candidates_per_segment ?? 0);
  const segmentDuration = Math.max(0, end - start);
  // 间隔自适应：段越长，候选帧越密，得设上限，否则 50 分钟一段会产出 60+ 张候选、
  // 十几张 contact sheet，子 agent 全看一遍的视觉 token 会吃掉整个预算。
  const adaptiveInterval = maxCandidates > 0
    ? Math.max(minInterval, Math.ceil(segmentDuration / maxCandidates))
    : minInterval;
  const interval = Number(args.interval ?? adaptiveInterval);
  const threshold = Number(args.scene ?? cfg.scene_threshold ?? 0.25);
  const maxHashDistance = Number(args['hash-distance'] ?? cfg.hash_distance ?? 6);
  const minGap = Number(args['min-gap'] ?? cfg.min_gap_seconds ?? 2);
  const cols = Number(args['sheet-cols'] ?? cfg.sheet_cols ?? 3);
  const rows = Number(args['sheet-rows'] ?? cfg.sheet_rows ?? 4);
  const candidateWidth = Number(args['candidate-width'] ?? cfg.candidate_width ?? 0);
  const skipKeyframes = args['skip-keyframes'] !== undefined
    ? args['skip-keyframes'] !== 'false' && args['skip-keyframes'] !== false
    : Boolean(cfg.scene_skip_keyframes);

  await mkdir(outdir, { recursive: true });
  const cands = path.join(outdir, 'cands');
  await mkdir(cands, { recursive: true });

  // 用分段视频切出来的 clip 时，本地时间与全局时间差一个 clip_start
  const clip = args.clip && args.clip !== true ? path.resolve(String(args.clip)) : null;
  const clipStart = Number(args['clip-start'] || 0);
  const input = clip || media;
  const localStart = clip ? Math.max(0, start - clipStart) : start;
  const localEnd = clip ? Math.max(0, end - clipStart) : end;
  const timeBase = clip ? clipStart : start;

  // 抽帧是 CPU 重活，和转写、OCR 共用一把锁
  const result = await withCpuLock(async () => {
    const options = { candidateWidth, skipKeyframes };
    const scene = await sceneFrames(input, localStart, localEnd, cands, threshold, timeBase, options);
    const periodic = await periodicFrames(input, localStart, localEnd, cands, interval, timeBase, options);
    const all = [...scene, ...periodic].sort((a, b) => a.t - b.t);

    // 先把候选按时间排成连续序列，一次 ffmpeg 算完所有 dHash
    const seqDir = path.join(outdir, '_hash_seq');
    await mkdir(seqDir, { recursive: true });
    for (let i = 0; i < all.length; i += 1) {
      await copyFile(all[i].file, path.join(seqDir, `${String(i + 1).padStart(6, '0')}.png`));
    }
    const hashes = await dhashBatch(seqDir, all.length);
    await rm(seqDir, { recursive: true, force: true });

    const kept = [];
    const keptHashes = [];
    for (const [i, cand] of all.entries()) {
      const hash = hashes[i] ?? null;
      const tooCloseInTime = kept.length && cand.t - kept[kept.length - 1].t < minGap;
      const tooSimilar = hash !== null && keptHashes.some((h) => hamming(h, hash) <= maxHashDistance);
      if (tooCloseInTime || tooSimilar) continue;
      kept.push(cand);
      if (hash !== null) keptHashes.push(hash);
    }

    const keptFrames = [];
    for (let i = 0; i < kept.length; i += 1) {
      const target = path.join(outdir, `c_${String(i + 1).padStart(5, '0')}.png`);
      await copyFile(kept[i].file, target);
      keptFrames.push({ index: i, file: target, t: kept[i].t, kind: kept[i].kind });
    }
    await rm(cands, { recursive: true, force: true });

    const sheets = await buildSheets(keptFrames, outdir, cols, rows, Number(args['tile-width'] ?? cfg.tile_width ?? 320));

    const indexPath = path.join(outdir, 'frames.json');
    await writeJson(indexPath, {
      source: input,
      start,
      end,
      clip_start: clip ? clipStart : null,
      candidate_width: candidateWidth,
      count: keptFrames.length,
      frames: keptFrames,
      sheets
    });

    process.stdout.write(
      `[FRAMES] candidates=${all.length} kept=${keptFrames.length} sheets=${sheets.length} ` +
      `input=${clip ? 'clip' : 'source'} width=${candidateWidth || 'full'} keyframes_only=${skipKeyframes} -> ${indexPath}\n`
    );
    return { frames: keptFrames, sheets, indexPath };
  });
  void result;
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
