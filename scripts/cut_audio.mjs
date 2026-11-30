#!/usr/bin/env node
/**
 * cut_audio.mjs — 按 plan_segments 的结果切出每段的音频与内嵌字幕。
 *
 * 产出：
 *   <outdir>/part-NN.wav          16kHz 单声道 PCM（本地 faster-whisper 的输入）
 *   <outdir>/part-NN.mp4          可选的视频分段（--video 时才切）
 *   <outdir>/subtitle_track_0.json  内嵌字幕轨（若存在），已按段切分并加全局偏移
 *   <outdir>/cut_manifest.json    切分清单
 *
 * --video 用的是「快速 seek + 流拷贝」，不重新编码，速度快但切点会落在关键帧上，
 * 所以清单里会记下每个分段的真实起点 clip_start，抽帧时用它换算全局时间。
 */
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { parseArgs, requireArg, readJson, writeJson, runOrThrow, run, round3 } from './lib.mjs';
import { parseSubtitle } from './parse_subtitle.mjs';

function sliceSubtitle(segments, segStart, segEnd) {
  return segments
    .filter((seg) => seg.end > segStart + 0.05 && seg.start < segEnd - 0.05)
    .map((seg) => ({
      index: 0,
      start: round3(seg.start - segStart),
      end: round3(seg.end - segStart),
      global_start: round3(seg.start),
      global_end: round3(seg.end),
      text: seg.text
    }))
    .map((seg, i) => ({ ...seg, index: i }));
}

/**
 * 流拷贝切出来的分段，真实起点会落在最近的关键帧上（可能略早于请求的 start）。
 * 这里探测它的实际起点，抽帧时用它换算全局时间。
 */
async function probeClipStart(clipPath, fallback) {
  const res = await run('ffprobe', [
    '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', clipPath
  ]);
  try {
    const info = JSON.parse(res.stdout);
    const formatStart = Number(info.format?.start_time);
    if (Number.isFinite(formatStart)) {
      const video = (info.streams || []).find((s) => s.codec_type === 'video');
      const streamStart = Number(video?.start_time);
      const base = Number.isFinite(streamStart) ? streamStart : formatStart;
      return round3(Math.max(0, fallback + base));
    }
  } catch { /* 用兜底值 */ }
  return round3(fallback);
}

async function main() {
  const args = parseArgs();
  const media = path.resolve(requireArg(args, 'input'));
  const planPath = path.resolve(requireArg(args, 'plan'));
  const outdir = path.resolve(requireArg(args, 'outdir'));
  const plan = await readJson(planPath);

  await mkdir(outdir, { recursive: true });
  const manifest = { media, outdir, parts: [] };
  const subtitleTracks = [];

  for (const seg of plan.segments) {
    const wav = path.join(outdir, `${seg.part_id}.wav`);
    await runOrThrow('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', String(seg.start),
      '-t', String(seg.duration),
      '-i', media,
      '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
      wav
    ]);
    const part = {
      part_id: seg.part_id,
      start: seg.start,
      end: seg.end,
      duration: seg.duration,
      wav,
      merged_tail: Boolean(seg.merged_tail)
    };

    if (args.video) {
      const clip = path.join(outdir, `${seg.part_id}.mp4`);
      const cut = await run('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', String(seg.start),
        '-t', String(seg.duration),
        '-i', media,
        '-c', 'copy', '-avoid_negative_ts', 'make_zero',
        clip
      ]);
      if (cut.ok) {
        part.clip = clip;
        part.clip_start = await probeClipStart(clip, seg.start);
        process.stdout.write(`[CUT] ${seg.part_id} video clip -> ${clip} (real start ${part.clip_start}s)\n`);
      } else {
        process.stdout.write(`[CUT] ${seg.part_id} video clip failed, continue without it\n`);
      }
    }

    manifest.parts.push(part);
    process.stdout.write(`[CUT] ${seg.part_id} ${seg.start}s-${seg.end}s -> ${wav}\n`);
  }

  // 内嵌字幕：整轨抽一次，再按段切片（比逐段 seek 可靠）
  const mediaInfo = args['media-info'] ? await readJson(path.resolve(String(args['media-info']))) : null;
  const trackCount = mediaInfo ? mediaInfo.subtitle_tracks.length : 0;
  for (let t = 0; t < trackCount; t += 1) {
    const srtPath = path.join(outdir, `subtitle_track_${t}.srt`);
    const res = await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', media,
      '-map', `0:s:${t}`,
      '-f', 'srt',
      srtPath
    ]);
    if (!res.ok) {
      process.stdout.write(`[CUT] subtitle track ${t} extract failed, skipping\n`);
      continue;
    }
    const { readFile } = await import('node:fs/promises');
    const parsed = parseSubtitle(await readFile(srtPath, 'utf8'));
    const perPart = {};
    for (const seg of plan.segments) {
      perPart[seg.part_id] = sliceSubtitle(parsed, seg.start, seg.end);
    }
    const trackJson = path.join(outdir, `subtitle_track_${t}.json`);
    await writeJson(trackJson, {
      source: srtPath,
      track_index: t,
      language: mediaInfo.subtitle_tracks[t].language,
      kind: 'embedded',
      full_count: parsed.length,
      per_part: perPart
    });
    subtitleTracks.push({ track_index: t, language: mediaInfo.subtitle_tracks[t].language, kind: 'embedded', json: trackJson, count: parsed.length });
    process.stdout.write(`[CUT] subtitle track ${t} (${parsed.length} cues) -> ${trackJson}\n`);
  }

  // 外部字幕（B 站用 yt-dlp --write-subs 下的 CC 字幕，需登录态才有）
  // 没有内嵌轨时，它就是 track 0 —— 双路比对全靠它。
  if (!subtitleTracks.length && args['source-dir']) {
    const sourceDir = path.resolve(String(args['source-dir']));
    const { readFile, readdir } = await import('node:fs/promises');
    let entries = [];
    try { entries = await readdir(sourceDir); } catch { /* 目录不存在就跳过 */ }
    const pick = entries.find((f) => /^source.*\.(srt|vtt)$/i.test(f))
      || entries.find((f) => /\.(srt|vtt)$/i.test(f));
    if (pick) {
      const subtitlePath = path.join(sourceDir, pick);
      const parsed = parseSubtitle(await readFile(subtitlePath, 'utf8'));
      if (parsed.length) {
        const perPart = {};
        for (const seg of plan.segments) {
          perPart[seg.part_id] = sliceSubtitle(parsed, seg.start, seg.end);
        }
        const trackJson = path.join(outdir, 'subtitle_track_0.json');
        await writeJson(trackJson, {
          source: subtitlePath,
          track_index: 0,
          language: 'zh',
          kind: 'external',
          full_count: parsed.length,
          per_part: perPart
        });
        subtitleTracks.push({ track_index: 0, language: 'zh', kind: 'external', json: trackJson, count: parsed.length });
        process.stdout.write(`[CUT] 外部字幕轨 0 (${parsed.length} cues) -> ${trackJson}\n`);
      }
    }
  }

  manifest.subtitle_tracks = subtitleTracks;
  await writeJson(path.join(outdir, 'cut_manifest.json'), manifest);
  process.stdout.write(`[CUT] done parts=${manifest.parts.length} subtitle_tracks=${subtitleTracks.length}\n`);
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
