#!/usr/bin/env node
/**
 * asr_retry.mjs — 对低置信片段做二次重转，并把结果覆盖回原逐字稿。
 *
 * 为什么需要这个脚本：本地转写没有字幕轨时，双路比对失效，纠错只剩「模型自己看着办」。
 * 但 faster-whisper 每个分段都带置信度信号，低置信说明这段大概率没听清。
 * 于是第二路 = **带术语表热词 + 温度回退的重转**。
 *
 * 为什么必须是脚本而不是让模型做：
 *   1. 不变量：`part-NN.transcript.json` 的 segments 必须与 `asr.json` 一一对应
 *      （同 index / 同 start / 同 end），模型手工合数组极易破坏它；
 *   2. 时间换算：全局时间 ↔ 音频内相对时间的转换不能靠心算；
 *   3. token：模型不需要看 lowconf.json / retry.json 的中间产物。
 *
 * 窗口合并：相邻的低置信片段合并成一次重转调用，减少进程与模型加载开销。
 *
 * 用法：
 *   node scripts/asr_retry.mjs \
 *     --audio <part-NN.wav> --offset <segment_start> \
 *     --asr <part-NN.asr.json> --lowconf <part-NN.lowconf.json> \
 *     --glossary references/glossary.md --out <part-NN.asr.json>
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, round3, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';

/** 把重叠/相邻的低置信片段合并成重转窗口。 */
export function mergeWindows(flagged, offset, padding = 1) {
  const items = (flagged || [])
    .map((item) => ({
      start: Math.max(0, Number(item.start) - offset - padding),
      end: Number(item.end) - offset + padding
    }))
    .filter((item) => Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start)
    .sort((a, b) => a.start - b.start);

  const windows = [];
  for (const item of items) {
    const last = windows[windows.length - 1];
    if (last && item.start <= last.end) {
      last.end = Math.max(last.end, item.end);
    } else {
      windows.push({ ...item });
    }
  }
  return windows;
}

/** 从术语表 markdown 里抽词，拼成 initial_prompt。 */
export function glossaryPrompt(markdown, limit = 24) {
  const terms = [];
  const seen = new Set();
  for (const line of String(markdown || '').split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 2) continue;
    if (/^词\s*\|/.test(cells[0]) || /^-+$/.test(cells[0])) continue;
    for (const cell of cells.slice(0, 2)) {
      const term = cell.replace(/[*`]/g, '').trim();
      if (!term || term.length > 40 || seen.has(term)) continue;
      if (/^(词|标准写法|说明|示例)$/.test(term)) continue;
      seen.add(term);
      terms.push(term);
      if (terms.length >= limit) return terms.join(', ');
    }
  }
  return terms.join(', ');
}

/**
 * 把重转出来的文本按时间比例摊回原窗口内的各 segment。
 * 段数不一致时保持原数组长度：多出来的文本并进最后一段，不足的补空串。
 */
export function overlayText(originalSegments, retriedText, windowStart, windowEnd) {
  const inWindow = originalSegments.filter(
    (seg) => Number(seg.end) > windowStart && Number(seg.start) < windowEnd
  );
  if (!inWindow.length) return 0;

  const text = String(retriedText || '').trim();
  const totalDuration = inWindow.reduce((sum, seg) => sum + (Number(seg.end) - Number(seg.start)), 0);
  if (!text) {
    for (const seg of inWindow) seg.text = '';
    return inWindow.length;
  }

  let cursor = 0;
  inWindow.forEach((seg, index) => {
    const span = Number(seg.end) - Number(seg.start);
    const share = index === inWindow.length - 1
      ? text.length - cursor
      : Math.round((span / totalDuration) * text.length);
    seg.text = text.slice(cursor, cursor + Math.max(0, share)).trim();
    cursor += Math.max(0, share);
  });
  return inWindow.length;
}

async function main() {
  const args = parseArgs();
  const skillRoot = skillRootFrom(import.meta.url);
  const config = await loadConfig(skillRoot);
  const retryCfg = (config.whisper || {}).retry || {};
  const maxRatio = Number(retryCfg.max_ratio ?? 0.5);

  const audio = path.resolve(requireArg(args, 'audio'));
  const offset = Number(args.offset || 0);
  const asrPath = path.resolve(requireArg(args, 'asr'));
  const lowconfPath = path.resolve(requireArg(args, 'lowconf'));
  const out = path.resolve(requireArg(args, 'out') || asrPath);
  const glossaryPath = args.glossary && args.glossary !== true
    ? path.resolve(String(args.glossary))
    : path.join(skillRoot, 'references', 'glossary.md');

  const asr = await readJson(asrPath);
  const lowconf = await readJson(lowconfPath);

  const summary = {
    source: 'asr_retry',
    offset,
    flagged_count: lowconf.flagged_count ?? 0,
    segment_count: (asr.segments || []).length,
    flagged_ratio: lowconf.flagged_ratio ?? 0,
    windows: [],
    retried_segments: 0,
    skipped_reason: null
  };

  // 闸门：整段都低置信时重转没有意义（多半是音频本身有问题），直接标 degraded
  if (!lowconf.flagged || !lowconf.flagged.length) {
    summary.skipped_reason = 'no_flagged_segments';
  } else if (maxRatio > 0 && Number(lowconf.flagged_ratio || 0) > maxRatio) {
    summary.skipped_reason = `flagged_ratio ${lowconf.flagged_ratio} > max_ratio ${maxRatio}`;
  }

  if (!summary.skipped_reason) {
    let prompt = '';
    try {
      prompt = glossaryPrompt(await readFile(glossaryPath, 'utf8'));
    } catch { /* 术语表读不到就用空提示 */ }

    const windows = mergeWindows(lowconf.flagged, offset);
    for (const [index, window] of windows.entries()) {
      const tmpOut = `${asrPath}.retry-${index}.json`;
      const argsList = [
        path.join(skillRoot, 'scripts', 'asr_transcribe.mjs'),
        '--audio', audio,
        '--offset', String(offset),
        '--clip-start', String(round3(window.start)),
        '--clip-end', String(round3(window.end)),
        '--out', tmpOut,
        '--temperature', String(retryCfg.temperature ?? 0.4),
        '--beam-size', String(retryCfg.beam_size ?? 8)
      ];
      if (prompt) argsList.push('--initial-prompt', prompt);

      const { spawnSync } = await import('node:child_process');
      const run = spawnSync(process.execPath, argsList, { encoding: 'utf8' });
      if (run.status !== 0) {
        summary.windows.push({ start: round3(window.start), end: round3(window.end), ok: false, error: String(run.stderr || '').slice(0, 200) });
        continue;
      }
      let retried = null;
      try {
        retried = await readJson(tmpOut);
      } catch {
        summary.windows.push({ start: round3(window.start), end: round3(window.end), ok: false, error: 'retry output unreadable' });
        continue;
      }
      await unlink(tmpOut).catch(() => {});

      const retriedText = (retried.segments || []).map((seg) => seg.text).join(' ').trim();
      const touched = overlayText(asr.segments || [], retriedText, window.start + offset, window.end + offset);
      summary.windows.push({
        start: round3(window.start),
        end: round3(window.end),
        ok: true,
        retried_segments: (retried.segments || []).length,
        overlaid: touched,
        text_length: retriedText.length
      });
      summary.retried_segments += touched;
    }
  }

  asr.retry = summary;
  await writeJson(out, asr);
  process.stdout.write(
    `[ASR_RETRY] flagged=${summary.flagged_count}/${summary.segment_count} ` +
    `windows=${summary.windows.length} retried=${summary.retried_segments} ` +
    `skipped=${summary.skipped_reason || 'no'} -> ${out}\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
