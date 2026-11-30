#!/usr/bin/env node
/**
 * render_output.mjs — 把模型产出的 notes.content.json 渲染成结构化笔记 notes.md。
 *
 * 职责边界：内容由模型产出，markdown 结构、时间戳格式、图片引用由脚本统一渲染，
 * 保证多次运行产出的笔记格式完全一致。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { parseArgs, requireArg, readJson, writeText, formatTimestamp } from './lib.mjs';

function renderPoints(points) {
  return (points || []).map((point) => {
    const stamp = point.t !== undefined && point.t !== null ? `\`${formatTimestamp(point.t)}\` ` : '';
    const speaker = point.speaker ? `（${point.speaker}）` : '';
    return `- ${stamp}${point.text || ''}${speaker}`;
  });
}

function renderImages(images) {
  return (images || []).map((image, i) => {
    const stamp = image.t !== undefined && image.t !== null ? `（${formatTimestamp(image.t)}）` : '';
    const caption = image.caption ? ` — ${image.caption}` : '';
    return `![${image.caption || `关键画面 ${i + 1}`}](${image.file})\n\n*图 ${i + 1}${stamp}${caption}*`;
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

  const sections = content.sections || [];
  sections.forEach((section, i) => {
    const range = section.start !== undefined && section.end !== undefined
      ? ` \`${formatTimestamp(section.start)}–${formatTimestamp(section.end)}\``
      : '';
    lines.push(`## ${i + 1}. ${section.title || '未命名章节'}${range}`);
    lines.push('');

    const points = renderPoints(section.points);
    if (points.length) {
      lines.push(...points);
      lines.push('');
    }

    const quotes = section.quotes || [];
    if (quotes.length) {
      lines.push('**金句**');
      lines.push('');
      for (const quote of quotes) {
        const stamp = quote.t !== undefined && quote.t !== null ? ` \`${formatTimestamp(quote.t)}\`` : '';
        lines.push(`> ${quote.text || ''}${stamp}`);
        lines.push('');
      }
    }

    const images = renderImages(section.images);
    if (images.length) {
      lines.push(...images);
      lines.push('');
    }

    const actions = section.actions || [];
    if (actions.length) {
      lines.push('**行动项**');
      lines.push('');
      for (const action of actions) {
        lines.push(`- [ ] ${typeof action === 'string' ? action : action.text || ''}`);
      }
      lines.push('');
    }
  });

  const glossary = content.glossary || [];
  if (glossary.length) {
    lines.push('## 术语表');
    lines.push('');
    lines.push('| 术语 | 说明 |');
    lines.push('|---|---|');
    for (const item of glossary) {
      lines.push(`| ${item.term || ''} | ${item.definition || ''} |`);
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
  process.stdout.write(`[NOTES] sections=${(content.sections || []).length} -> ${out}\n`);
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
