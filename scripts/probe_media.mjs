#!/usr/bin/env node
/**
 * probe_media.mjs — 用 ffprobe 读取媒体元信息，产出 media_info.json。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { parseArgs, requireArg, runOrThrow, writeJson, round3 } from './lib.mjs';

function evalRatio(rate) {
  if (!rate) return null;
  const [a, b] = String(rate).split('/').map(Number);
  if (!b) return Number.isFinite(a) ? a : null;
  return b ? a / b : null;
}

export function buildMediaInfo(probe, input) {
  const format = probe.format || {};
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const subtitles = streams
    .filter((s) => s.codec_type === 'subtitle')
    .map((s, i) => ({
      index: s.index,
      ordinal: i,
      language: (s.tags && (s.tags.language || s.tags.LANGUAGE)) || 'und',
      title: (s.tags && s.tags.title) || null,
      codec: s.codec_name
    }));

  const duration = Number(format.duration || (video && video.duration) || (audio && audio.duration) || 0);
  const chapters = (format.chapters || []).map((c) => ({
    start: Number(c.start_time || 0),
    end: Number(c.end_time || 0),
    title: (c.tags && c.tags.title) || ''
  }));

  return {
    input,
    duration: Number.isFinite(duration) ? round3(duration) : 0,
    has_video: Boolean(video),
    has_audio: Boolean(audio),
    width: video ? video.width : null,
    height: video ? video.height : null,
    fps: video ? evalRatio(video.r_frame_rate) : null,
    video_codec: video ? video.codec_name : null,
    audio_codec: audio ? audio.codec_name : null,
    audio_channels: audio ? audio.channels : null,
    audio_sample_rate: audio ? audio.sample_rate : null,
    subtitle_tracks: subtitles,
    chapters
  };
}

async function main() {
  const args = parseArgs();
  const input = path.resolve(requireArg(args, 'input'));
  const out = path.resolve(requireArg(args, 'out'));

  const result = await runOrThrow('ffprobe', [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    '-show_chapters',
    input
  ]);

  const info = buildMediaInfo(JSON.parse(result.stdout), input);
  await writeJson(out, info);
  process.stdout.write(
    `[PROBE] duration=${info.duration}s audio=${info.has_audio} video=${info.has_video} ` +
    `sub_tracks=${info.subtitle_tracks.length} -> ${out}\n`
  );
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
