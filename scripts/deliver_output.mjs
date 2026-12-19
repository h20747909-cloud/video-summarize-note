import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatTimestamp,
  loadConfig,
  parseArgs,
  readJson,
  requireArg,
  run,
  sameFile,
  writeJson,
  writeText
} from './lib.mjs';


async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function parseTargets(targetsArg = null, config = null) {
  const deliveryCfg = config?.delivery || {};
  const supported = deliveryCfg.supported_targets || [
    'local-markdown',
    'archive-library',
    'summary-card',
    'feishu-doc'
  ];
  const raw = Array.isArray(targetsArg)
    ? targetsArg
    : targetsArg && targetsArg !== true
      ? String(targetsArg).split(',').map((s) => s.trim()).filter(Boolean)
      : deliveryCfg.default_targets || ['local-markdown', 'archive-library'];

  if (raw.length === 0) {
    throw new Error('[NO_DELIVERY_TARGETS] 至少需要指定一个交付出口');
  }
  for (const target of raw) {
    if (!supported.includes(target)) {
      throw new Error(
        `[UNKNOWN_DELIVERY_TARGET] 不支持的交付出口 "${target}"，可选: ${supported.join(', ')}`
      );
    }
  }
  return [...new Set(raw)];
}

export function extractHighlightsFromNotes(notesText, maxBullets = 8) {
  const lines = String(notesText || '').split(/\r?\n/);
  let title = '';
  const headings = [];
  const bullets = [];
  const claims = [];
  let inClaimsSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!title && trimmed.startsWith('# ')) {
      title = trimmed.slice(2).trim();
      continue;
    }
    if (/^##\s+/.test(trimmed)) {
      const heading = trimmed.replace(/^##\s+/, '').trim();
      inClaimsSection = heading.includes('核心论点');
      if (!inClaimsSection && !heading.includes('速查表') && !heading.includes('术语表')) {
        headings.push(heading);
      }
      continue;
    }
    if (inClaimsSection && /^\d+\.\s+/.test(trimmed)) {
      claims.push(trimmed.replace(/^\d+\.\s+/, '').trim());
      continue;
    }
    if (/^[-*]\s+/.test(trimmed) && bullets.length < maxBullets) {
      bullets.push(trimmed.replace(/^[-*]\s+/, '').trim());
    }
  }

  return {
    title,
    headings: headings.slice(0, maxBullets),
    bullets: bullets.length > 0 ? bullets.slice(0, maxBullets) : headings.slice(0, maxBullets),
    claims: claims.slice(0, maxBullets)
  };
}

export function buildSummaryCard({
  notesText = '',
  title = '',
  source = '',
  duration = '',
  category = '',
  tags = [],
  config = null
} = {}) {
  const cardCfg = config?.delivery?.summary_card || {};
  const maxBullets = Number(cardCfg.max_bullets ?? 8);
  const includeClaims = cardCfg.include_claims !== false;
  const parsed = extractHighlightsFromNotes(notesText, maxBullets);
  const finalTitle = title || parsed.title || '视频笔记摘要';

  const durationLabel =
    typeof duration === 'number' && Number.isFinite(duration)
      ? formatTimestamp(duration)
      : String(duration || '').trim();

  const cardJson = {
    title: finalTitle,
    source: source || null,
    duration: durationLabel || null,
    category: category || null,
    tags: Array.isArray(tags) ? tags : [],
    bullets: parsed.bullets,
    claims: includeClaims ? parsed.claims : []
  };

  const mdLines = [`**${finalTitle}**`];
  const metaParts = [];
  if (category) metaParts.push(`分类: ${category}`);
  if (durationLabel) metaParts.push(`时长: ${durationLabel}`);
  if (metaParts.length > 0) mdLines.push(metaParts.join(' | '));
  if (cardJson.bullets.length > 0) {
    mdLines.push('');
    for (const item of cardJson.bullets) {
      mdLines.push(`- ${item}`);
    }
  }
  if (cardJson.claims.length > 0) {
    mdLines.push('');
    mdLines.push('核心论点：');
    for (const claim of cardJson.claims) {
      mdLines.push(`- ${claim}`);
    }
  }
  if (source) {
    mdLines.push('');
    mdLines.push(`来源: ${source}`);
  }

  return {
    cardJson,
    cardMarkdown: `${mdLines.join('\n')}\n`
  };
}

export async function deliverOutputs({
  workDir,
  targets = null,
  title = '',
  source = '',
  duration = '',
  libraryRoot = null,
  skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  config = null
} = {}) {
  const cfg = config || (await loadConfig(skillRoot));
  const selectedTargets = parseTargets(targets, cfg);
  const notesPath = path.join(workDir, 'notes.md');
  const transcriptPath = path.join(workDir, 'transcript.md');

  if (!(await pathExists(notesPath))) {
    throw new Error(`[DELIVERY_INPUT_MISSING] 缺少 ${notesPath}`);
  }

  const notesText = await readFile(notesPath, 'utf8');
  const results = {};

  if (selectedTargets.includes('local-markdown')) {
    results['local-markdown'] = {
      status: 'ok',
      notes_md: notesPath,
      transcript_md: (await pathExists(transcriptPath)) ? transcriptPath : null,
      assets_dir: (await pathExists(path.join(workDir, 'assets'))) ? path.join(workDir, 'assets') : null
    };
  }

  let tagData = null;
  const tagPath = path.join(workDir, 'artifacts', 'tag.json');
  if (await pathExists(tagPath)) {
    tagData = await readJson(tagPath);
  }

  if (selectedTargets.includes('archive-library')) {
    const resolvedRoot = libraryRoot || cfg.library?.root || null;
    if (!resolvedRoot) {
      results['archive-library'] = {
        status: 'needs_library_root',
        default_root: cfg.library?.default_root || '~/Documents/视频笔记库'
      };
    } else {
      const classifyArgs = [
        path.join(skillRoot, 'scripts', 'classify_output.mjs'),
        '--notes', notesPath,
        '--title', title || extractHighlightsFromNotes(notesText).title || path.basename(workDir),
        '--root', resolvedRoot,
        '--out', tagPath
      ];
      if (await pathExists(transcriptPath)) classifyArgs.push('--transcript', transcriptPath);
      if (source) classifyArgs.push('--source', source);
      if (duration) classifyArgs.push('--duration', String(duration));

      const cls = await run('node', classifyArgs);
      if (!cls.ok) {
        throw new Error(`[CLASSIFY_FAILED] ${cls.stderr || cls.stdout}`);
      }
      tagData = await readJson(tagPath);

      const arch = await run('node', [
        path.join(skillRoot, 'scripts', 'archive_output.mjs'),
        '--work-dir', workDir,
        '--root', resolvedRoot,
        '--tag', tagPath,
        '--title', title || tagData.title || path.basename(workDir)
      ]);
      if (!arch.ok) {
        throw new Error(`[ARCHIVE_FAILED] ${arch.stderr || arch.stdout}`);
      }
      const match = String(arch.stdout || '').match(/\[ARCHIVE\]\s+.*?\s+->\s+(.+)/);
      const archivedTo = match ? match[1].trim() : null;
      const idx = await run('node', [
        path.join(skillRoot, 'scripts', 'library_index.mjs'),
        '--root', resolvedRoot
      ]);
      results['archive-library'] = {
        status: 'ok',
        category: tagData.category,
        archived_to: archivedTo,
        index_updated: idx.ok
      };
    }
  }

  if (selectedTargets.includes('summary-card')) {
    const { cardJson, cardMarkdown } = buildSummaryCard({
      notesText,
      title,
      source,
      duration,
      category: tagData?.category || '',
      tags: tagData?.tags || [],
      config: cfg
    });
    const cardFilename = cfg.delivery?.summary_card?.filename || 'summary-card.md';
    const cardMdPath = path.join(workDir, cardFilename);
    const cardJsonPath = path.join(workDir, 'artifacts', 'summary-card.json');
    await writeText(cardMdPath, cardMarkdown);
    await writeJson(cardJsonPath, cardJson);
    results['summary-card'] = {
      status: 'ok',
      card_md: cardMdPath,
      card_json: cardJsonPath
    };
  }

  if (selectedTargets.includes('feishu-doc')) {
    const archivedTo = results['archive-library']?.archived_to || null;
    results['feishu-doc'] = {
      status: archivedTo ? 'ready_for_publish_to_feishu' : 'pending_archive',
      archived_to: archivedTo,
      next_step: '由 publish_to_feishu 契约调用内置 scripts/feishu/publish.mjs 或宿主飞书插件执行发布（仅飞书环境）'
    };
  }

  return {
    ok: true,
    targets: selectedTargets,
    results
  };
}

async function main() {
  const args = parseArgs();
  const workDir = path.resolve(requireArg(args, 'work-dir'));
  const output = await deliverOutputs({
    workDir,
    targets: args.targets && args.targets !== true ? String(args.targets) : null,
    title: args.title && args.title !== true ? String(args.title) : '',
    source: args.source && args.source !== true ? String(args.source) : '',
    duration: args.duration && args.duration !== true ? String(args.duration) : '',
    libraryRoot: args.root && args.root !== true ? String(args.root) : null
  });
  if (args.out && args.out !== true) {
    await writeJson(path.resolve(String(args.out)), output);
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
