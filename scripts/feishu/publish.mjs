#!/usr/bin/env node
/**
 * publish.mjs — 把主 skill 的归档条目发布到飞书云文档，并回写链接到本地知识库。
 *
 * 编排的步骤（每一步都能单独重跑）：
 *   1. 校验归档目录
 *   2. prepare_md.mjs 转换 Markdown
 *   3. lark-cli docs +create 建文档
 *   4. lark-cli docs +fetch 回读校验
 *   5. 回写 meta.json + feishu.json
 *   6. 刷新知识库索引
 *
 * 用法：
 *   node publish.mjs --archive-dir <归档目录> [--force] [--dry-run]
 *   node publish.mjs --archive-dir <归档目录> --with-transcript
 *   node publish.mjs --archive-dir <归档目录> --share-email a@b.com
 *   node publish.mjs --archive-dir <归档目录> --move-to-wiki --wiki-space-id spcnXXX
 */
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { prepareFile, parseFrontMatter, stripFrontMatter } from './prepare_md.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 找主 skill 的 scripts/ 目录。
 *
 * 本 skill 可能被 junction 安装到 `~/.minimax/skills/`，此时相对路径会指向
 * 安装目录而不是仓库 —— 所以按候选列表逐个找。
 *
 * 找不到主 skill 时回退到**自带**的 refresh_library_index.mjs：
 * 本 skill 要能独立成一个仓库发布，不能依赖主 skill 在旁边。
 */
function findIndexScript() {
  const candidates = [
    path.resolve(HERE, '..', 'library_index.mjs'),
    path.resolve(HERE, '..', '..', '..', 'video-summarize-note', 'scripts', 'library_index.mjs'),
    path.resolve(HERE, '..', '..', 'video-to-notes-layered', 'video-to-notes-layered', 'scripts', 'library_index.mjs'),
    path.resolve(HERE, '..', '..', '..', 'video-to-notes-layered', 'video-to-notes-layered', 'scripts', 'library_index.mjs'),
    path.resolve(HERE, 'refresh_library_index.mjs')
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[candidates.length - 1];
}

function parseArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 调 lark-cli。
 *
 * lark-cli 失败时**把 JSON 写进 stderr 并以非零码退出**，成功时 JSON 在 stdout。
 * 所以这里不抛异常，而是把两路输出合并交给调用方解析。
 *
 * 二进制可用 `LARK_CLI_BIN` 覆盖：指向 `.mjs` / `.js` 时用 node 跑（便于测试桩），
 * 指向可执行文件时直接跑。
 */
async function runLark(args, options = {}) {
  const override = process.env.LARK_CLI_BIN;
  let command = 'lark-cli';
  let commandArgs = args;
  if (override && /\.(mjs|cjs|js)$/i.test(override)) {
    command = process.execPath;
    commandArgs = [override, ...args];
  } else if (override) {
    command = override;
  }
  try {
    const { stdout, stderr } = await execFileAsync(command, commandArgs, {
      maxBuffer: 64 * 1024 * 1024,
      ...options
    });
    return { stdout: stdout || '', stderr: stderr || '', code: 0 };
  } catch (error) {
    return {
      stdout: error.stdout || '',
      stderr: error.stderr || String(error.message || ''),
      code: typeof error.code === 'number' ? error.code : 1
    };
  }
}

/** lark-cli 失败时会把 JSON 写进 stdout（exit code 非 0）。 */
function parseCliOutput(stdout, stderr = '') {
  for (const text of [stdout, stderr]) {
    const raw = String(text || '').trim();
    if (!raw) continue;
    try {
      return JSON.parse(raw);
    } catch { /* 试下一路 */ }
    const start = raw.indexOf('{');
    if (start !== -1) {
      try {
        return JSON.parse(raw.slice(start));
      } catch { /* 继续 */ }
    }
  }
  return { ok: false, error: { message: String(stderr || stdout || 'lark-cli 无输出').trim() } };
}

/**
 * 全量 scope 清单 —— 与 references/scopes.md 一致。
 *
 * 报错时给的是「本次调用缺的那几个」，但用户要去后台**一次开齐**，
 * 否则会一轮一轮试。附上完整清单与申请链接。
 */
export const REQUIRED_SCOPES = [
  'docx:document', 'docx:document:create', 'docx:document:readonly',
  'drive:drive', 'drive:drive:readonly', 'drive:file', 'drive:file:upload',
  'space:folder:create', 'space:document:retrieve',
  'docs:doc', 'docs:permission.member:create',
  'docs:permission.setting:read', 'docs:permission.setting:write_only',
  'wiki:wiki', 'wiki:wiki:readonly', 'wiki:node:create', 'wiki:space:retrieve',
  'search:docs:read',
  'im:message', 'im:message:send_as_bot'
];

export const SCOPE_APPLY_URL =
  'https://open.feishu.cn/page/scope-apply?clientID=cli_ab8331aa1f611d1e';

function fail(code, message, extra = {}) {
  const payload = { ok: false, error: { code, message, ...extra } };
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = 1;
  return payload;
}

async function readMeta(archiveDir) {
  const metaPath = path.join(archiveDir, 'meta.json');
  if (!(await exists(metaPath))) return {};
  try {
    // Windows 上的编辑工具常写 UTF-8 BOM，JSON.parse 会被 BOM 卡住。
    const raw = await readFile(metaPath, 'utf8');
    return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch {
    return {};
  }
}

/** 从 notes.md 的 front-matter 里补 title（meta.json 没有时用）。 */
async function titleFromNotes(archiveDir) {
  const notesPath = path.join(archiveDir, 'notes.md');
  if (!(await exists(notesPath))) return '';
  const raw = await readFile(notesPath, 'utf8');
  const { frontMatter } = stripFrontMatter(raw);
  const meta = parseFrontMatter(frontMatter);
  if (meta.title) return meta.title;
  const line = raw.split('\n').find((item) => /^#\s+/.test(item));
  return line ? line.replace(/^#\s+/, '').trim() : '';
}

async function createDocument({ archiveDir, mdFile, title, dryRun }) {
  // CWD 必须是归档目录：飞书 Markdown 的 `@./` 图片路径相对 lark-cli 的 CWD 解析。
  const args = [
    'docs', '+create',
    '--doc-format', 'markdown',
    '--content', '@./.feishu-build/notes.md',
    '--title', title,
    '--format', 'json'
  ];
  if (dryRun) {
    args.push('--dry-run');
  }
  const result = await runLark(args, { cwd: archiveDir });
  const parsed = parseCliOutput(result.stdout, result.stderr);
  if (parsed.ok === false) {
    const missing = parsed.error?.missing_scopes || [];
    throw Object.assign(new Error(parsed.error?.message || 'lark-cli docs +create failed'), {
      code: missing.length ? 'SCOPE_MISSING' : 'CREATE_FAILED',
      missingScopes: missing,
      consoleUrl: parsed.error?.console_url || '',
      detail: parsed
    });
  }
  const doc = parsed.data?.document || {};
  return {
    documentId: doc.document_id || '',
    url: doc.url || '',
    revisionId: doc.revision_id ?? null,
    warnings: parsed.data?.warnings || [],
    tips: parsed.data?.tips || '',
    permissionGrant: parsed.data?.permission_grant || null,
    raw: parsed
  };
}

async function verifyDocument(documentId, archiveDir, dryRun) {
  const args = ['docs', '+fetch', '--doc', documentId, '--scope', 'outline', '--format', 'json'];
  if (dryRun) args.push('--dry-run');
  const result = await runLark(args, { cwd: archiveDir });
  const parsed = parseCliOutput(result.stdout, result.stderr);
  if (parsed.ok === false) {
    throw Object.assign(new Error(parsed.error?.message || 'lark-cli docs +fetch failed'), {
      code: 'VERIFY_FAILED',
      detail: parsed
    });
  }
  const content = parsed.data?.content || parsed.data?.document?.content || '';
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  return {
    ok: true,
    length: text.length,
    headings: (text.match(/^#{1,6}\s/gm) || []).length
  };
}

async function addMember(documentId, email, archiveDir, dryRun) {
  const args = [
    'drive', '+member-add',
    '--token', documentId,
    '--type', 'docx',
    '--member-type', 'email',
    '--member-id', email,
    '--perm', 'edit',
    '--format', 'json',
    '--yes'
  ];
  if (dryRun) args.push('--dry-run');
  const result = await runLark(args, { cwd: archiveDir });
  const parsed = parseCliOutput(result.stdout, result.stderr);
  if (parsed.ok === false) {
    throw Object.assign(new Error(parsed.error?.message || 'lark-cli drive +member-add failed'), {
      code: 'SHARE_FAILED',
      missingScopes: parsed.error?.missing_scopes || [],
      detail: parsed
    });
  }
  return parsed.data?.member || null;
}

async function moveToWiki(documentId, spaceId, parentToken, archiveDir, dryRun) {
  const args = [
    'wiki', '+move',
    '--obj-type', 'docx',
    '--obj-token', documentId,
    '--target-space-id', spaceId,
    '--format', 'json'
  ];
  if (parentToken) args.push('--target-parent-token', parentToken);
  if (dryRun) args.push('--dry-run');
  const result = await runLark(args, { cwd: archiveDir });
  const parsed = parseCliOutput(result.stdout, result.stderr);
  if (parsed.ok === false) {
    throw Object.assign(new Error(parsed.error?.message || 'lark-cli wiki +move failed'), {
      code: 'WIKI_MOVE_FAILED',
      missingScopes: parsed.error?.missing_scopes || [],
      detail: parsed
    });
  }
  return parsed.data || {};
}

async function sendMessage(chatId, markdown, archiveDir, dryRun) {
  const args = ['im', '+messages-send', '--chat-id', chatId, '--markdown', markdown, '--format', 'json'];
  if (dryRun) args.push('--dry-run');
  const result = await runLark(args, { cwd: archiveDir });
  const parsed = parseCliOutput(result.stdout, result.stderr);
  if (parsed.ok === false) {
    throw Object.assign(new Error(parsed.error?.message || 'lark-cli im +messages-send failed'), {
      code: 'SEND_FAILED',
      missingScopes: parsed.error?.missing_scopes || [],
      detail: parsed
    });
  }
  return parsed.data || {};
}

async function refreshIndex(libraryRoot, dryRun) {
  if (!libraryRoot) return { skipped: 'no-library-root' };
  const script = findIndexScript();
  if (!existsSync(script)) return { skipped: 'index-script-not-found', looked_in: script };
  const args = [script, '--root', libraryRoot];
  if (dryRun) args.push('--dry-run');
  const result = await execFileAsync(process.execPath, args, { maxBuffer: 16 * 1024 * 1024 });
  return { ok: true, output: String(result.stdout || '').trim() };
}

async function main() {
  const args = parseArgs();
  const dryRun = Boolean(args['dry-run']);
  const archiveDirArg = args['archive-dir'];
  if (!archiveDirArg || archiveDirArg === true) {
    return fail('MISSING_ARG', '--archive-dir is required');
  }
  const archiveDir = path.resolve(String(archiveDirArg));

  const notesPath = path.join(archiveDir, 'notes.md');
  if (!(await exists(notesPath))) {
    return fail('ARCHIVE_INCOMPLETE', `归档目录缺少 notes.md：${archiveDir}`);
  }
  const meta = await readMeta(archiveDir);
  const title = (meta.title && meta.title !== 'true') ? String(meta.title) : await titleFromNotes(archiveDir);

  const buildDir = path.join(archiveDir, '.feishu-build');
  await mkdir(buildDir, { recursive: true });
  const prepared = await prepareFile(notesPath, archiveDir, path.join(archiveDir, 'assets'), path.join(buildDir, 'notes.md'));

  if (dryRun) {
    const plan = {
      ok: true,
      dry_run: true,
      title,
      archive_dir: archiveDir,
      prepared_md: path.join(buildDir, 'notes.md'),
      images: prepared.stats.images,
      missing_images: prepared.stats.missing,
      already_published: Boolean(meta.feishu_url),
      existing_url: meta.feishu_url || '',
      would_create: meta.feishu_url && !args.force
        ? []
        : ['docs +create', 'docs +fetch (verify)', 'write meta.json / feishu.json']
    };
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }

  // 已发布过：默认不重复建文档。
  if (meta.feishu_url && !args.force) {
    return fail('ALREADY_PUBLISHED', `这条已经发过飞书：${meta.feishu_url}（加 --force 重建）`, {
      url: meta.feishu_url,
      document_id: meta.feishu_doc_id || ''
    });
  }

  let created;
  try {
    created = await createDocument({ archiveDir, mdFile: path.join(buildDir, 'notes.md'), title, dryRun });
  } catch (error) {
    return fail(error.code || 'CREATE_FAILED', error.message, {
      missing_scopes: error.missingScopes || [],
      console_url: error.consoleUrl || SCOPE_APPLY_URL,
      required_scopes: REQUIRED_SCOPES,
      hint: '应用需要在开发者后台一次性开齐 required_scopes 并重新发版；开通前不必重试。'
    });
  }

  let verify = { ok: false, skipped: true };
  try {
    verify = await verifyDocument(created.documentId, archiveDir, dryRun);
  } catch (error) {
    verify = { ok: false, error: error.message };
  }

  const publishedAt = new Date().toISOString();
  const record = {
    title,
    feishu_url: created.url,
    feishu_doc_id: created.documentId,
    feishu_published_at: publishedAt,
    feishu_warnings: created.warnings,
    verify
  };

  // 回写 meta.json（保留原有字段）。
  const nextMeta = { ...meta, ...record };
  await writeFile(path.join(archiveDir, 'meta.json'), `${JSON.stringify(nextMeta, null, 2)}\n`, 'utf8');
  await writeFile(path.join(archiveDir, 'feishu.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');

  const libraryRoot = meta.archived_to
    ? path.resolve(meta.archived_to, '..', '..')
    : (args['library-root'] && args['library-root'] !== true ? path.resolve(String(args['library-root'])) : '');
  const index = await refreshIndex(libraryRoot, dryRun);

  const output = {
    ok: true,
    title,
    document_id: created.documentId,
    url: created.url,
    warnings: created.warnings,
    tips: created.tips,
    permission_grant: created.permissionGrant,
    verify,
    images: prepared.stats.images,
    missing_images: prepared.stats.missing,
    meta_updated: path.join(archiveDir, 'meta.json'),
    archived_to: archiveDir,
    index
  };

  // 逐字稿（可选）
  if (args['with-transcript']) {
    const transcriptPath = path.join(archiveDir, 'transcript.md');
    if (!(await exists(transcriptPath))) {
      output.transcript = { ok: false, error: 'transcript.md not found' };
    } else {
      const preparedTranscript = await prepareFile(
        transcriptPath, archiveDir, path.join(archiveDir, 'assets'), path.join(buildDir, 'transcript.md')
      );
      const transcriptTitle = `${title}｜逐字稿`;
      try {
        const result = await runLark([
          'docs', '+create', '--doc-format', 'markdown',
          '--content', '@./.feishu-build/transcript.md',
          '--title', transcriptTitle, '--format', 'json'
        ], { cwd: archiveDir });
        const parsed = parseCliOutput(result.stdout, result.stderr);
        if (parsed.ok === false) {
          output.transcript = { ok: false, error: parsed.error?.message || 'create failed' };
        } else {
          output.transcript = {
            ok: true,
            document_id: parsed.data?.document?.document_id || '',
            url: parsed.data?.document?.url || '',
            images: preparedTranscript.stats.images
          };
        }
      } catch (error) {
        output.transcript = { ok: false, error: error.message };
      }
    }
  }

  // 协作者（对外可见，需用户确认后再跑）
  if (args['share-email'] && args['share-email'] !== true) {
    try {
      output.share = {
        ok: true,
        member: await addMember(created.documentId, String(args['share-email']), archiveDir, dryRun)
      };
    } catch (error) {
      output.share = { ok: false, error: error.message, missing_scopes: error.missingScopes || [] };
    }
  }

  // 搬进知识库
  if (args['move-to-wiki'] && args['wiki-space-id'] && args['wiki-space-id'] !== true) {
    try {
      output.wiki = await moveToWiki(
        created.documentId,
        String(args['wiki-space-id']),
        args['wiki-parent-token'] && args['wiki-parent-token'] !== true ? String(args['wiki-parent-token']) : '',
        archiveDir,
        dryRun
      );
    } catch (error) {
      output.wiki = { ok: false, error: error.message, missing_scopes: error.missingScopes || [] };
    }
  }

  // 发到会话
  if (args['chat-id'] && args['chat-id'] !== true) {
    try {
      output.sent = await sendMessage(
        String(args['chat-id']),
        `**${title}**\n${created.url}`,
        archiveDir,
        dryRun
      );
    } catch (error) {
      output.sent = { ok: false, error: error.message, missing_scopes: error.missingScopes || [] };
    }
  }

  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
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
    fail('UNEXPECTED', error.message || String(error));
  });
}
