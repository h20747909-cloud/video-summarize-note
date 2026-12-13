#!/usr/bin/env node
/**
 * classify_output.mjs — 按参考目录（taxonomy）给笔记与逐字稿打分类标签。
 *
 * 打分规则：
 *   标题命中权重 3，摘要/小节标题命中权重 2，正文命中权重 1。
 *   总分 >= taxonomy.min_score 才算命中；否则落到 taxonomy.default_category。
 *
 * 关键词匹配：
 *   纯 ASCII 关键词按单词边界匹配（避免 "AI" 命中 "said"），中文按子串匹配。
 *
 * 产出 artifacts/tag.json：
 *   {
 *     "category": { "id": "ai", "name": "AI 与大模型", "dir": "AI与大模型" },
 *     "score": 12, "confidence": 0.72, "runner_up": {...},
 *     "matched": [ { "category_id": "ai", "keyword": "大模型", "count": 4, "weight": 2 } ],
 *     "scores": { "ai": 12, "engineering": 2 },
 *     "target_dir": "<root>/AI与大模型"
 *   }
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import {
  parseArgs, requireArg, readJson, writeJson, loadConfig, skillRootFrom, sameFile, expandHome
} from './lib.mjs';

const ASCII_ONLY = /^[\x00-\x7F]+$/;

export function countHits(text, keyword) {
  if (!text || !keyword) return 0;
  if (ASCII_ONLY.test(keyword)) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`, 'gi');
    return (text.match(pattern) || []).length;
  }
  let count = 0;
  let index = text.indexOf(keyword);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(keyword, index + keyword.length);
  }
  return count;
}

function splitSections(markdown) {
  const lines = String(markdown || '').split('\n');
  const headings = [];
  const body = [];
  for (const line of lines) {
    if (/^#{1,6}\s/.test(line)) headings.push(line);
    else body.push(line);
  }
  return { headings: headings.join('\n'), body: body.join('\n') };
}

export function classify({ title = '', notes = '', transcript = '', taxonomy }) {
  const minScore = Number(taxonomy.min_score ?? 3);
  const defaultCategory = taxonomy.default_category || { id: 'uncategorized', name: '未分类', dir: '未分类' };

  const notesParts = splitSections(notes);
  const transcriptParts = splitSections(transcript);
  const titleText = String(title || '');

  const buckets = [
    { text: titleText, weight: 3, field: 'title' },
    { text: `${notesParts.headings}\n${transcriptParts.headings}`, weight: 2, field: 'headings' },
    { text: notesParts.body, weight: 1, field: 'notes_body' },
    { text: transcriptParts.body, weight: 1, field: 'transcript_body' }
  ];

  const scores = {};
  const matched = [];
  for (const category of taxonomy.categories || []) {
    let score = 0;
    for (const keyword of category.keywords || []) {
      let keywordScore = 0;
      for (const bucket of buckets) {
        const hits = countHits(bucket.text, keyword);
        if (hits) keywordScore += hits * bucket.weight;
      }
      if (keywordScore > 0) {
        score += keywordScore;
        matched.push({ category_id: category.id, keyword, count: keywordScore });
      }
    }
    scores[category.id] = score;
  }

  const ranked = Object.entries(scores)
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);

  const top = ranked[0] || { id: null, score: 0 };
  const second = ranked[1] || { id: null, score: 0 };
  const byId = new Map((taxonomy.categories || []).map((c) => [c.id, c]));

  const hit = top.score >= minScore && byId.has(top.id);
  const category = hit
    ? byId.get(top.id)
    : { ...defaultCategory, matched_by: 'default' };
  const total = ranked.reduce((sum, item) => sum + item.score, 0);
  const confidence = total > 0
    ? Math.round((top.score / total) * 100) / 100
    : 0;

  return {
    category: { id: category.id, name: category.name, dir: category.dir },
    score: top.score,
    min_score: minScore,
    matched: hit ? matched.filter((m) => m.category_id === category.id) : [],
    all_matched: matched,
    scores,
    runner_up: second.id ? { id: second.id, score: second.score, name: byId.get(second.id)?.name || second.id } : null,
    confidence,
    fallback: !hit,
    title: titleText
  };
}

async function main() {
  const args = parseArgs();
  const skillRoot = skillRootFrom(import.meta.url);
  const config = await loadConfig(skillRoot);

  const taxonomyPath = path.resolve(
    String(args.taxonomy || path.join(skillRoot, config.library?.taxonomy_file || 'references/taxonomy.json'))
  );
  const taxonomy = await readJson(taxonomyPath);

  const notesPath = args.notes && args.notes !== true ? path.resolve(String(args.notes)) : null;
  const transcriptPath = args.transcript && args.transcript !== true ? path.resolve(String(args.transcript)) : null;
  const notes = notesPath ? await readFile(notesPath, 'utf8') : '';
  const transcript = transcriptPath ? await readFile(transcriptPath, 'utf8') : '';

  let title = args.title && args.title !== true ? String(args.title) : '';
  if (!title && notes) {
    const match = notes.match(/^#\s+(.+)$/m);
    if (match) title = match[1].trim();
  }

  // 视频来源与时长：知识库条目的「出处」信息，必须带上
  let source = args.source && args.source !== true ? String(args.source) : '';
  if (!source && transcript) {
    const match = transcript.match(/^- 来源：`(.+)`/m);
    if (match) source = match[1].trim();
  }
  const duration = args.duration && args.duration !== true ? String(args.duration) : '';

  const result = classify({ title, notes, transcript, taxonomy });
  result.source = source;
  result.duration = duration;

  const rootArg = args.root && args.root !== true ? String(args.root) : (config.library?.root || '');
  const root = rootArg ? path.resolve(expandHome(rootArg)) : null;
  result.library_root = root;
  result.target_dir = root ? path.join(root, result.category.dir) : null;
  result.taxonomy_file = taxonomyPath;

  const out = path.resolve(requireArg(args, 'out'));
  await writeJson(out, result);
  process.stdout.write(
    `[CLASSIFY] category=${result.category.id} (${result.category.name}) score=${result.score} ` +
    `confidence=${result.confidence} fallback=${result.fallback} -> ${out}\n`
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
