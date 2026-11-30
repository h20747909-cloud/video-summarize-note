#!/usr/bin/env node
/**
 * ocr_frames.mjs — 对候选帧跑 tesseract，把 OCR 文本与置信度回填到帧索引。
 *
 * OCR 文本是最廉价的画面语义信号：文字多 = 幻灯片/图表，信息密度高；
 * 完全为空 = 大概率纯人脸或空镜。模型选图时以此作为主要判据之一。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import {
  parseArgs, requireArg, readJson, writeJson, run, round3, loadConfig, skillRootFrom
} from './lib.mjs';
import { withCpuLock } from './resource_lock.mjs';

export function parseTsv(text) {
  const lines = String(text || '').split('\n');
  const header = lines.findIndex((l) => l.includes('conf') && l.includes('text'));
  if (header === -1) return { words: [], avgConfidence: 0 };
  const rows = lines.slice(header + 1);
  const words = [];
  let confSum = 0;
  let confCount = 0;
  for (const row of rows) {
    const cols = row.split('\t');
    if (cols.length < 12) continue;
    const level = Number(cols[0]);
    const conf = Number(cols[10]);
    const value = (cols[11] || '').trim();
    if (level !== 5 || !value) continue;
    if (Number.isFinite(conf) && conf >= 0) {
      confSum += conf;
      confCount += 1;
    }
    words.push(value);
  }
  return { words, text: words.join(' '), avgConfidence: confCount ? round3(confSum / confCount) : 0 };
}

async function main() {
  const args = parseArgs();
  const indexPath = path.resolve(requireArg(args, 'index'));
  const out = path.resolve(requireArg(args, 'out'));
  const config = await loadConfig(skillRootFrom(import.meta.url));
  const cfg = config.frames || {};
  const lang = args.lang && args.lang !== true ? String(args.lang) : (cfg.ocr_lang || 'chi_sim+eng');
  const psm = args.psm && args.psm !== true ? String(args.psm) : '6';

  const index = await readJson(indexPath);
  // OCR 是 CPU 重活，和转写、抽帧共用一把锁（目标机器 1 核 3GB）
  await withCpuLock(async () => {
    for (const frame of index.frames) {
      const res = await run('tesseract', [frame.file, 'stdout', '-l', lang, '--psm', psm, 'tsv']);
      if (!res.ok) {
        frame.ocr_text = '';
        frame.ocr_conf = 0;
        continue;
      }
      const parsed = parseTsv(res.stdout);
      frame.ocr_text = parsed.text;
      frame.ocr_conf = parsed.avgConfidence;
      frame.ocr_words = parsed.words.length;
    }
  });

  await writeJson(out, index);
  const withText = index.frames.filter((f) => f.ocr_text).length;
  process.stdout.write(`[OCR] ${withText}/${index.frames.length} frames have text -> ${out}\n`);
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
