#!/usr/bin/env node
/**
 * estimate_tokens.mjs — 量化这个 skill 的提示词体积（静态层 + 运行期层）。
 *
 * 为什么需要它：省 token 这件事不能靠感觉，必须能重复量。本脚本是唯一的口径来源，
 * 优化前后各跑一次，用同一张表对比。
 *
 * 口径：
 *   静态层  L0 = SKILL.md（主 agent 常驻）
 *           L1 = functions/*.md + references/*.md（主 agent 按需读）
 *           L2 = sub-skills/**（每个子 agent 独占，整份重复 N 次）
 *           L3 = scripts/**（只执行，不进上下文）
 *   运行期  主 agent  = L0 + 各步骤实际读入的函数契约与 reference
 *           子 agent  = (L2 + 子 agent 需要读的 references) × 段数 N
 *
 * token 估算：CJK 字符按 1 字 ≈ 1 token，其余字符按 4 字符 ≈ 1 token。
 * 这是粗口径，够用来比较改造前后，不要当成精确计费值。
 *
 * 用法：
 *   node scripts/estimate_tokens.mjs            # 人类可读表格
 *   node scripts/estimate_tokens.mjs --json     # 机器可读
 *   node scripts/estimate_tokens.mjs --segments 6
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { readdir, stat, readFile } from 'node:fs/promises';
import { parseArgs, sameFile, loadConfig } from './lib.mjs';

const CJK = /[㐀-鿿豈-﫿぀-ヿ＀-￯]/;

export function estimateTokens(text) {
  const value = String(text || '');
  let cjk = 0;
  for (const char of value) if (CJK.test(char)) cjk += 1;
  const rest = value.length - cjk;
  return Math.round(cjk + rest / 4);
}

async function fileSize(filePath) {
  try {
    const info = await stat(filePath);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

async function listFiles(dir) {
  const out = [];
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/** 契约里提到的 reference 文件（提到 scripts/ 的不算，那只是执行）。 */
export function referencedReferences(text) {
  const found = new Set();
  const pattern = /references\/([A-Za-z0-9._-]+\.(?:md|json))/g;
  let match = pattern.exec(String(text || ''));
  while (match) {
    found.add(match[1]);
    match = pattern.exec(String(text || ''));
  }
  // 子 agent 手册用占位符传路径，这里补上映射
  const placeholderMap = {
    correction_policy: 'correction-policy.md',
    glossary: 'glossary.md',
    taxonomy: 'taxonomy.json'
  };
  for (const [placeholder, file] of Object.entries(placeholderMap)) {
    if (new RegExp(`\\{\\{${placeholder}\\}\\}`).test(String(text || ''))) found.add(file);
  }
  return [...found];
}

/**
 * 看图（contact sheet）的视觉 token 估算。
 *
 * 口径：sheet 像素由 frames 段的 tile_width / sheet_cols / sheet_rows 推出，
 * token ≈ (宽px × 高px) / 750 —— 视觉模型常用的近似。
 * **这是估算**，依赖具体视觉模型的实现；但「张数」与「像素」是可复核的推导量。
 */
export function estimateVisualTokens(framesConfig = {}, candidates = 0) {
  const cols = Number(framesConfig.sheet_cols ?? 3);
  const rows = Number(framesConfig.sheet_rows ?? 4);
  const tileWidth = Number(framesConfig.tile_width ?? 320);
  const aspect = Number(framesConfig.aspect ?? 16 / 9);
  const tileHeight = Math.round(tileWidth / aspect);
  const margin = 6;
  const padding = 4;
  const width = cols * tileWidth + (cols + 1) * margin;
  const height = rows * tileHeight + (rows + 1) * padding;
  const perSheet = Math.round((width * height) / 750);
  const perSheetFrames = cols * rows;
  const sheets = Math.ceil(candidates / perSheetFrames);
  return {
    cols,
    rows,
    tile_width: tileWidth,
    sheet_width_px: width,
    sheet_height_px: height,
    per_sheet_frames: perSheetFrames,
    sheets,
    tokens_per_sheet: perSheet,
    tokens_total: perSheet * sheets,
    candidates
  };
}

export async function measure(skillRoot, segmentCount = 1, duration = 0) {
  const config = await loadConfig(skillRoot);
  const functionsDir = path.join(skillRoot, 'functions');
  const referencesDir = path.join(skillRoot, 'references');
  const subSkillsDir = path.join(skillRoot, 'sub-skills');
  const scriptsDir = path.join(skillRoot, 'scripts');

  const functionFiles = (await listFiles(functionsDir)).filter((f) => f.endsWith('.md'));
  const referenceFiles = (await listFiles(referencesDir));
  const subSkillFiles = await listFiles(subSkillsDir);
  const scriptFiles = await listFiles(scriptsDir);

  const sumChars = async (files) => {
    let chars = 0;
    for (const file of files) chars += await fileSize(file);
    return chars;
  };

  const l0Files = [path.join(skillRoot, 'SKILL.md')];
  const l0Chars = await sumChars(l0Files);

  // 主 agent 每一步读什么：由函数契约里出现的 references/xxx 推导
  const perFunction = [];
  const readByMain = new Set();
  for (const file of functionFiles) {
    const text = await readFile(file, 'utf8');
    const refs = referencedReferences(text);
    let chars = await fileSize(file);
    for (const ref of refs) {
      const target = path.join(referencesDir, ref);
      chars += await fileSize(target);
      readByMain.add(ref);
    }
    perFunction.push({
      function: path.basename(file),
      chars,
      tokens: estimateTokens(await readFile(file, 'utf8')),
      references: refs
    });
  }
  const l1FunctionsChars = await sumChars(functionFiles);
  const l1RefsReadChars = await sumChars([...readByMain].map((r) => path.join(referencesDir, r)));
  const l1RefsAllChars = await sumChars(referenceFiles);

  // 子 agent：L2 全量 + 手册里点名的 references
  const l2Chars = await sumChars(subSkillFiles);
  let workerText = '';
  for (const file of subSkillFiles) {
    if (path.basename(file) === 'SKILL.md') workerText += await readFile(file, 'utf8');
  }
  const subRefs = referencedReferences(workerText);
  const subRefsChars = await sumChars(subRefs.map((r) => path.join(referencesDir, r)));
  const l3Chars = await sumChars(scriptFiles);

  // 主 agent：把「常驻 + 每步真读到的文本」拼起来算 token
  const mainTexts = [await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8')];
  for (const file of functionFiles) {
    mainTexts.push(await readFile(file, 'utf8'));
    const text = await readFile(file, 'utf8');
    for (const ref of referencedReferences(text)) {
      try { mainTexts.push(await readFile(path.join(referencesDir, ref), 'utf8')); } catch { /* skip */ }
    }
  }
  const mainAgentText = mainTexts.join('\n');

  // 子 agent：L2 全量 + 手册点名的 references
  const subTexts = [];
  for (const file of subSkillFiles) subTexts.push(await readFile(file, 'utf8'));
  for (const ref of subRefs) {
    try { subTexts.push(await readFile(path.join(referencesDir, ref), 'utf8')); } catch { /* skip */ }
  }
  const subAgentText = subTexts.join('\n');

  const mainAgentChars = mainAgentText.length;
  const subAgentChars = subAgentText.length;

  // 看图视觉 token：按每段时长估候选帧数（固定间隔兜底 + 场景帧，再按候选上限夹住）
  const framesCfg = config.frames || {};
  const minInterval = Number(framesCfg.min_interval_seconds ?? framesCfg.interval_seconds ?? 45);
  const maxCandidates = Number(framesCfg.max_candidates_per_segment ?? 0);
  const perSegmentSeconds = segmentCount > 0 ? (duration / segmentCount) : duration;
  const adaptiveInterval = maxCandidates > 0
    ? Math.max(minInterval, Math.ceil(perSegmentSeconds / maxCandidates))
    : minInterval;
  const candidatesPerSegment = Math.ceil(perSegmentSeconds / adaptiveInterval);
  const visual = estimateVisualTokens(framesCfg, candidatesPerSegment);
  visual.segments = segmentCount;
  visual.tokens_all_segments = visual.tokens_total * segmentCount;

  // 子 agent 读逐字稿的成本：完整 asr.json vs 模型视图 slim 版
  // 每段字节数是实测值（见 pipeline-config.json 的 asr_view）。
  // JSON 结构是 ASCII，按 4 字符 ≈ 1 token 折算；正文（可能是中文）按 1 字 ≈ 1 token 折算。
  const viewCfg = config.asr_view || {};
  const fullRecord = Number(viewCfg.full_record_bytes ?? 508);
  const slimRecord = Number(viewCfg.slim_record_bytes ?? 186);
  const textBytes = Number(viewCfg.text_bytes_estimate ?? 60);
  const perMinute = Number(viewCfg.segments_per_minute ?? 12);
  const segmentsPerSegment = Math.max(1, Math.round((perSegmentSeconds / 60) * perMinute));

  const fullOverheadTokens = Math.round(((fullRecord - textBytes) / 4) * segmentsPerSegment);
  const slimOverheadTokens = Math.round(((slimRecord - textBytes) / 4) * segmentsPerSegment);
  const textTokens = Math.round(textBytes * segmentsPerSegment); // 正文本身，不可免

  const transcriptRead = {
    segments_per_segment: segmentsPerSegment,
    full_bytes: fullRecord * segmentsPerSegment,
    slim_bytes: slimRecord * segmentsPerSegment,
    saved_bytes: (fullRecord - slimRecord) * segmentsPerSegment,
    full_overhead_tokens: fullOverheadTokens,
    slim_overhead_tokens: slimOverheadTokens,
    text_tokens: textTokens,
    full_tokens: fullOverheadTokens + textTokens,
    slim_tokens: slimOverheadTokens + textTokens
  };
  transcriptRead.saved_tokens = transcriptRead.full_tokens - transcriptRead.slim_tokens;
  transcriptRead.saved_tokens_all_segments = transcriptRead.saved_tokens * segmentCount;

  return {
    generated_at: new Date().toISOString(),
    segment_count: segmentCount,
    duration_seconds: duration,
    static: {
      l0: { files: 1, bytes: l0Chars, chars: (await readFile(l0Files[0], 'utf8')).length, tokens: estimateTokens(await readFile(l0Files[0], 'utf8')) },
      l1_functions: { files: functionFiles.length, bytes: l1FunctionsChars },
      l1_references_read_by_main: { files: readByMain.size, bytes: l1RefsReadChars },
      l1_references_total: { files: referenceFiles.length, bytes: l1RefsAllChars },
      l2_per_sub_agent: { files: subSkillFiles.length, bytes: l2Chars },
      l3_scripts_executed: { files: scriptFiles.length, bytes: l3Chars }
    },
    runtime: {
      main_agent_total: {
        chars: mainAgentChars,
        tokens: estimateTokens(mainAgentText),
        reads: [...readByMain]
      },
      sub_agent_each: {
        chars: subAgentChars,
        tokens: estimateTokens(subAgentText),
        references: subRefs
      },
      sub_agent_all: {
        chars: subAgentChars * segmentCount,
        tokens: estimateTokens(subAgentText) * segmentCount
      },
      visual_tokens: visual,
      transcript_read: transcriptRead
    },
    per_function: perFunction,
    notes: [
      '静态层的单位是**字节**，运行期的单位是**字符** —— 两者不可直接比较（中文 UTF-8 是 3 字节/字）',
      '主 agent 总文本 = SKILL.md + Σ(每个函数契约 + 它点名的 references)',
      '子 agent 每段 = sub-skills/** + 手册点名的 references；全流程 × 段数',
      '视觉 token 是**估算**（(sheet宽×高)/750），依赖具体视觉模型实现',
      'token 估算：CJK 1 字 ≈ 1 token，其余 4 字符 ≈ 1 token（粗口径）'
    ]
  };
}

async function main() {
  const args = parseArgs();
  const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const segments = Number(args.segments || 1);
  const duration = Number(args.duration || 0);
  const result = await measure(skillRoot, segments, duration);

  // 精确 token：把实际读到的文本拼起来算，而不是用字符数除系数
  const filesToRead = [path.join(skillRoot, 'SKILL.md')];
  for (const dir of ['functions', 'references', 'sub-skills']) {
    for (const file of await listFiles(path.join(skillRoot, dir))) filesToRead.push(file);
  }
  let allText = '';
  for (const file of filesToRead) {
    try { allText += await readFile(file, 'utf8'); } catch { /* skip */ }
  }
  result.static.all_docs_bytes = allText.length;
  result.static.all_docs_tokens = estimateTokens(allText);

  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
  const lines = [];
  lines.push('=== 静态层（单位：字节）===');
  lines.push(`  L0 SKILL.md（主 agent 常驻）      ${kb(result.static.l0.bytes).padStart(9)}  ${String(result.static.l0.tokens).padStart(7)} tok`);
  lines.push(`  L1 functions/*.md（${result.static.l1_functions.files} 个）      ${kb(result.static.l1_functions.bytes).padStart(9)}`);
  lines.push(`  L1 references（主 agent 会读的 ${result.static.l1_references_read_by_main.files} 个）  ${kb(result.static.l1_references_read_by_main.bytes).padStart(9)}`);
  lines.push(`  L1 references（全部 ${result.static.l1_references_total.files} 个）      ${kb(result.static.l1_references_total.bytes).padStart(9)}`);
  lines.push(`  L2 sub-skills/**（每个子 agent）  ${kb(result.static.l2_per_sub_agent.bytes).padStart(9)}`);
  lines.push(`  L3 scripts/**（只执行，不入上下文） ${kb(result.static.l3_scripts_executed.bytes).padStart(9)}`);
  lines.push('');
  lines.push('=== 运行期（单位：字符）===');
  lines.push(`  主 agent 全程（常驻 + 按需读）    ${kb(result.runtime.main_agent_total.chars).padStart(9)}  ${String(result.runtime.main_agent_total.tokens).padStart(7)} tok`);
  lines.push(`  单个子 agent（L2 + 附加 reference）${kb(result.runtime.sub_agent_each.chars).padStart(9)}  ${String(result.runtime.sub_agent_each.tokens).padStart(7)} tok`);
  lines.push(`  ${segments} 段时子 agent 合计        ${kb(result.runtime.sub_agent_all.chars).padStart(9)}  ${String(result.runtime.sub_agent_all.tokens).padStart(7)} tok`);
  const visual = result.runtime.visual_tokens;
  lines.push(`  看图视觉 token（估算，${segments} 段）  ${String(visual.tokens_all_segments).padStart(9)}  tok  (${visual.sheets} sheet/段 × ${visual.tokens_per_sheet} tok, ${visual.sheet_width_px}×${visual.sheet_height_px}px)`);
  const read = result.runtime.transcript_read;
  lines.push(`  逐字稿读入/段 完整=${read.full_tokens} tok（结构 ${read.full_overhead_tokens} + 正文 ${read.text_tokens}）  slim=${read.slim_tokens} tok  省 ${read.saved_tokens} tok  (${segments} 段共省 ${read.saved_tokens_all_segments} tok)`);
  lines.push('');
  lines.push('=== 各函数契约体量（含它点名的 references）===');
  for (const item of result.per_function.sort((a, b) => b.chars - a.chars)) {
    lines.push(`  ${item.function.padEnd(26)} ${kb(item.chars).padStart(9)}  ${item.references.join(', ') || '-'}`);
  }
  lines.push('');
  lines.push(`全库文档合计：${kb(result.static.all_docs_bytes)} / ${result.static.all_docs_tokens} tok`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
