#!/usr/bin/env node
/**
 * render_output.mjs — 把模型产出的 notes.content.json 渲染成结构化笔记 notes.md。
 *
 * 职责边界：内容由模型产出，markdown 结构、时间戳格式、图片引用由脚本统一渲染，
 * 保证多次运行产出的笔记格式完全一致。
 *
 * 渲染结构（参考「总结稿」那种成稿）：
 *   # 标题
 *   > 来源 / 时长 / 生成时间
 *   ## 一、章标题          ← 一级用中文数字
 *   ### 1.1 小节标题       ← 二级用「父序号.序号」
 *   #### 1.1.1 子小节      ← 三级
 *   段落 / 表格 / 引用块 / 列表 / 图片 / 行动项
 *   ## 附：关键人物/事件速查表
 *   ## 附：视频核心论点（可摘录）
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { parseArgs, requireArg, readJson, writeText, formatTimestamp, chineseNumber } from './lib.mjs';

function stampOf(t) {
  return t === undefined || t === null ? '' : `〔${formatTimestamp(t)}〕`;
}

/** 段落块：段首带时间戳。 */
function renderParagraph(block) {
  return `${stampOf(block.t)}${block.text || ''}`.trim();
}

/**
 * 表格单元格的转义。
 * GFM 用 `|` 分列、用换行分行 —— 单元格里出现这两个字符会把整张表打散：
 * `A|B` 会多出一列，单元格里的换行会把一行截成两行。
 *
 * 竖线前的**整段**反斜杠都要翻倍：解析器按「反斜杠 + 标点」成对消费，
 * 只翻倍紧挨竖线的最后一个会留下落单的 `|`，表格照样被拆列。
 * 不含竖线的反斜杠一律不动 —— 行内代码里的 Windows 路径（`C:\Users\...`）要原样显示。
 */
export function escapeCell(value) {
  return String(value ?? '')
    .replace(/\\+(?=\|)/g, (run) => '\\'.repeat(run.length * 2))
    .replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, ' ');
}

/** 表格块：表头 + 数据行。列数不齐时补空列，不截断。 */
function renderTable(block) {
  const headers = (block.headers || []).map((cell) => escapeCell(cell));
  const rows = (block.rows || []).map((row) => {
    const cells = (row || []).map((cell) => escapeCell(cell));
    while (cells.length < headers.length) cells.push('');
    return cells.slice(0, Math.max(headers.length, 1));
  });
  const width = Math.max(headers.length, ...rows.map((row) => row.length), 1);
  const pad = (row) => {
    const copy = [...row];
    while (copy.length < width) copy.push('');
    return copy;
  };
  const lines = [];
  if (block.caption) lines.push(`**${block.caption}**`, '');
  lines.push(`| ${pad(headers).join(' | ')} |`);
  lines.push(`|${Array(width).fill('---').join('|')}|`);
  for (const row of rows) lines.push(`| ${pad(row).join(' | ')} |`);
  return lines;
}

/** 列表块：items 是字符串或 {text, t}。 */
function renderList(block) {
  const ordered = block.ordered === true;
  return (block.items || []).map((item, index) => {
    const text = typeof item === 'string' ? item : (item?.text || '');
    const t = typeof item === 'string' ? null : item?.t;
    const prefix = ordered ? `${index + 1}. ` : '- ';
    return `${prefix}${stampOf(t)}${text}`.trim();
  });
}

/** 引用块：> 原文。 */
function renderQuote(block) {
  return `> ${block.text || ''}${block.t !== undefined && block.t !== null ? ` \`${formatTimestamp(block.t)}\`` : ''}`;
}

/** 图片块：图 + 图注。 */
function renderImages(images, counter) {
  const lines = [];
  for (const image of images || []) {
    counter.n += 1;
    const stamp = image.t !== undefined && image.t !== null ? `（${formatTimestamp(image.t)}）` : '';
    const caption = image.caption ? ` — ${image.caption}` : '';
    lines.push(`![${image.caption || `关键画面 ${counter.n}`}](${image.file})`);
    lines.push('');
    lines.push(`*图 ${counter.n}${stamp}${caption}*`);
    lines.push('');
  }
  return lines;
}

function renderBlocks(blocks, counter) {
  const lines = [];
  for (const block of blocks || []) {
    switch (block.type) {
      case 'paragraph':
        lines.push(renderParagraph(block), '');
        break;
      case 'table':
        lines.push(...renderTable(block), '');
        break;
      case 'list':
        lines.push(...renderList(block), '');
        break;
      case 'quote':
        lines.push(renderQuote(block), '');
        break;
      case 'image':
        lines.push(...renderImages([block], counter));
        break;
      case 'actions':
        lines.push('**行动项**', '');
        for (const item of block.items || []) {
          const text = typeof item === 'string' ? item : (item?.text || '');
          lines.push(`- [ ] ${text}`);
        }
        lines.push('');
        break;
      default:
        break;
    }
  }
  return lines;
}

/**
 * 渲染一个章节节点。
 * depth 0 = 章（一、二、…），1 = 小节（1.1），2 = 子小节（1.1.1）。
 * numberPath 是祖先序号链，例如 [3, 4] -> "3.4"。
 */
function renderNode(node, depth, numberPath, lines, counter) {
  const heading = depth === 0
    ? `## ${chineseNumber(numberPath[0])}、${node.title || '未命名章节'}`
    : `${'#'.repeat(Math.min(depth + 2, 6))} ${numberPath.join('.')} ${node.title || '未命名小节'}`;

  lines.push(heading, '');
  if (node.lead) {
    lines.push(node.lead, '');
  }
  lines.push(...renderBlocks(node.blocks, counter));

  const children = node.sections || [];
  children.forEach((child, index) => {
    renderNode(child, depth + 1, [...numberPath, index + 1], lines, counter);
  });
}

export function renderNotes(content, meta = {}) {
  const lines = [];
  lines.push(`# ${content.title || '视频笔记'}`);
  lines.push('');
  if (meta.source) lines.push(`- 来源：\`${meta.source}\``);
  if (meta.duration) lines.push(`- 时长：${formatTimestamp(meta.duration)}`);
  if (meta.generated_at) lines.push(`- 生成时间：${meta.generated_at}`);
  lines.push('');

  if (content.summary) {
    lines.push('## 摘要');
    lines.push('');
    lines.push(content.summary);
    lines.push('');
  }

  const counter = { n: 0 };
  const chapters = content.chapters || [];
  chapters.forEach((chapter, index) => {
    renderNode(chapter, 0, [index + 1], lines, counter);
  });

  for (const appendix of content.appendices || []) {
    lines.push(`## 附：${appendix.title || '附录'}`, '');
    if (appendix.type === 'table') {
      lines.push(...renderTable(appendix), '');
    } else if (appendix.type === 'list') {
      for (const item of appendix.items || []) {
        lines.push(`${appendix.ordered === false ? '- ' : '1. '}${typeof item === 'string' ? item : (item?.text || '')}`);
      }
      lines.push('');
    }
  }

  const glossary = content.glossary || [];
  if (glossary.length) {
    lines.push('## 术语表');
    lines.push('');
    lines.push('| 术语 | 说明 |');
    lines.push('|---|---|');
    for (const item of glossary) {
      lines.push(`| ${escapeCell(item.term)} | ${escapeCell(item.definition)} |`);
    }
    lines.push('');
  }

  if (content.open_questions && content.open_questions.length) {
    lines.push('## 未解问题');
    lines.push('');
    for (const question of content.open_questions) {
      lines.push(`- ${question}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

async function main() {
  const args = parseArgs();
  const content = await readJson(path.resolve(requireArg(args, 'content')));
  const out = path.resolve(requireArg(args, 'out'));
  let meta = {};
  if (args['media-info']) {
    const info = await readJson(path.resolve(String(args['media-info'])));
    meta = { source: info.input, duration: info.duration };
  }
  await writeText(out, renderNotes(content, meta));
  process.stdout.write(`[NOTES] chapters=${(content.chapters || []).length} -> ${out}\n`);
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
