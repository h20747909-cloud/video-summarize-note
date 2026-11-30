#!/usr/bin/env node
/**
 * parse_subtitle.mjs — 双向字幕/逐字稿转换。
 *
 * 读入 : SRT / VTT  -> 统一 segments JSON
 * 写出 : segments JSON -> SRT（供双路比对使用，不额外消耗 ASR 额度）
 *
 * 用法:
 *   node parse_subtitle.mjs --input sub.srt --out sub.json
 *   node parse_subtitle.mjs --from-asr asr.json --out asr.srt
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { parseArgs, requireArg, readJson, writeJson, writeText, round3 } from './lib.mjs';

function parseTimestamp(raw) {
  const text = String(raw || '').trim().replace(',', '.');
  const m = text.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!m) return null;
  const hours = Number(m[1] || 0);
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  const millis = Number(String(m[4] || '0').padEnd(3, '0'));
  return round3(hours * 3600 + minutes * 60 + seconds + millis / 1000);
}

export function parseSubtitle(text) {
  const cleaned = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/^WEBVTT.*$/m, '')
    .replace(/^\d+$/gm, '');
  const blocks = cleaned.split(/\n{2,}/);
  const segments = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const arrowIndex = lines.findIndex((l) => l.includes('-->'));
    if (arrowIndex === -1) continue;
    const [leftRaw, rightRaw] = lines[arrowIndex].split('-->');
    // VTT 的时间戳后面可能带 cue 设置（align:start / position:50%），只取第一个 token
    const left = String(leftRaw || '').trim().split(/\s+/)[0];
    const right = String(rightRaw || '').trim().split(/\s+/)[0];
    const start = parseTimestamp(left);
    const end = parseTimestamp(right);
    if (start === null || end === null) continue;
    const body = lines.slice(arrowIndex + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (!body) continue;
    segments.push({ index: segments.length, start, end: round3(end), text: body });
  }
  return segments;
}

export function toSrt(segments) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = (value) => {
    const total = Math.max(0, Number(value) || 0);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = Math.floor(total % 60);
    const ms = Math.round((total - Math.floor(total)) * 1000);
    return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
  };
  return segments
    .map((seg, i) => `${i + 1}\n${stamp(seg.start)} --> ${stamp(seg.end)}\n${seg.text}\n`)
    .join('\n');
}

async function main() {
  const args = parseArgs();

  if (args['from-asr']) {
    const source = await readJson(path.resolve(String(args['from-asr'])));
    const segments = source.segments || [];
    const out = path.resolve(requireArg(args, 'out'));
    await writeText(out, toSrt(segments));
    process.stdout.write(`[SUBTITLE] wrote ${segments.length} cues -> ${out}\n`);
    return;
  }

  const input = path.resolve(requireArg(args, 'input'));
  const out = path.resolve(requireArg(args, 'out'));
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(input, 'utf8');
  const segments = parseSubtitle(text);
  await writeJson(out, { source: input, count: segments.length, segments });
  process.stdout.write(`[SUBTITLE] parsed ${segments.length} cues -> ${out}\n`);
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
