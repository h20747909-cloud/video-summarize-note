#!/usr/bin/env node
/**
 * subtitle_to_asr.mjs — local-lite 的 subtitle_only 路径用：
 * 把字幕轨切片（subtitle_track_N.json 的 per_part[part]）转成下游可读的 part-NN.asr.json。
 *
 * 为什么需要它：local-lite 有字幕轨时跳过本地 ASR，但下游的 stitch / compose 都按
 * part-NN.asr.json 读取分段。没有这个转换，「subtitle_only」会直接卡在缺文件上。
 *
 * 产出：--out 指定的 asr 形状 JSON（segments[] 为全局时间）+ 旁挂 .asr.slim.json / .asr.txt。
 *
 * 用法：
 *   node scripts/subtitle_to_asr.mjs --track <cut>/subtitle_track_0.json --part part-01 \
 *     --offset 0 --out <cut>/part-01.asr.json
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, readJson, writeJson, writeText, round3, sameFile, requireArg } from './lib.mjs';

export function convertSubtitleTrack({ track = {}, part, offset = 0, duration = null } = {}) {
  const cues = (track.per_part && track.per_part[part]) || [];
  const segments = cues
    .map((cue, i) => {
      const start = Number(cue.global_start ?? (Number(cue.start ?? 0) + offset));
      const end = Number(cue.global_end ?? (Number(cue.end ?? 0) + offset));
      return { index: i, start: round3(start), end: round3(end), text: String(cue.text || '').trim() };
    })
    .filter((seg) => seg.text && Number.isFinite(seg.start) && Number.isFinite(seg.end));
  segments.forEach((seg, i) => { seg.index = i; });
  const maxEnd = segments.reduce((max, seg) => Math.max(max, seg.end), 0);
  const dur = duration !== null && duration !== undefined && Number.isFinite(Number(duration))
    ? round3(Number(duration))
    : round3(maxEnd);
  return {
    source: 'subtitle',
    engine: 'subtitle',
    offset: Number(offset) || 0,
    duration: dur,
    language: track.language ?? null,
    segments
  };
}

export function buildSlim(payload) {
  return {
    source: 'subtitle',
    engine: 'subtitle',
    offset: payload.offset,
    duration: payload.duration,
    language: payload.language,
    segments: (payload.segments || []).map(({ index, start, end, text }) => ({ index, start, end, text }))
  };
}

export function buildCompactText(payload) {
  const lines = [`# lang=${payload.language ?? 'n/a'} offset=${payload.offset ?? 0} duration=${payload.duration ?? 0}`];
  for (const seg of payload.segments || []) {
    const clean = String(seg.text || '').replace(/\r?\n+/g, ' ').trim();
    lines.push(`${seg.index}|${seg.start}-${seg.end}|${clean}`);
  }
  return `${lines.join('\n')}\n`;
}

export function sidecarPaths(out) {
  if (/\.asr\.json$/.test(out)) {
    return {
      slim: out.replace(/\.asr\.json$/, '.asr.slim.json'),
      txt: out.replace(/\.asr\.json$/, '.asr.txt')
    };
  }
  const base = out.replace(/\.json$/, '');
  return { slim: `${base}.slim.json`, txt: `${base}.txt` };
}

async function main() {
  const args = parseArgs();
  const track = await readJson(path.resolve(requireArg(args, 'track')));
  const part = String(requireArg(args, 'part'));
  const out = path.resolve(requireArg(args, 'out'));
  const offset = args.offset !== undefined && args.offset !== true ? Number(args.offset) : 0;
  const duration = args.duration !== undefined && args.duration !== true ? Number(args.duration) : null;
  const payload = convertSubtitleTrack({ track, part, offset, duration });
  await writeJson(out, payload);
  const side = sidecarPaths(out);
  await writeJson(side.slim, buildSlim(payload));
  await writeText(side.txt, buildCompactText(payload));
  process.stdout.write(`[SUB2ASR] part=${part} segments=${payload.segments.length} -> ${out}\n`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
