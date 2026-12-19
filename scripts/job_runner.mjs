#!/usr/bin/env node
/**
 * job_runner.mjs — 把 skill 的确定性流水线串成能在后台跑完的作业。
 *
 * 为什么需要它：转写 / 抽帧 / OCR 在 1–4 核机器上一跑就是几十分钟，不能塞进
 * agent 的一次 turn。这个脚本把 Step 1–3 的确定性步骤（下载 → 探测 → 切段 → 切片 →
 * 转写链 → 抽帧 / OCR）按 execution_plan 的 commands[] 在后台依次跑完，状态落盘到
 * <work_dir>/artifacts/job.json；到「模型写作」边界（各段 part-NN.transcript.json /
 * summary.json，以及成稿的 notes.editorial.json）停下来，把要写的文件与提示词放进
 * artifacts/writing/ 等待交接；模型写完后再 resume，继续 stitch → compose_sections →
 * merge_notes → render_output → verify_notes → measure_notes → deliver_output。
 *
 * 用法：
 *   node scripts/job_runner.mjs start --source <url|path> [--name <目录名>] [--title <标题>]
 *        [--profile <预设>] [--targets <出口列表>] [--writer-cmd "<shell 命令模板>"]
 *        [--work-dir <作业目录>] [--foreground] [--json]
 *   node scripts/job_runner.mjs status [<job_dir|job_id>] [--json]
 *   node scripts/job_runner.mjs logs <job_dir|job_id> [--tail N]
 *   node scripts/job_runner.mjs resume <job_dir|job_id> [--detach] [--json]
 *
 * 状态：queued → running ⇄ awaiting_model → done / failed。
 * 机读状态：<work_dir>/artifacts/job.json；日志：<work_dir>/logs/job.log。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import {
  expandHome,
  loadConfig,
  readJson,
  sameFile,
  skillRootFrom,
  writeJson,
  writeText
} from './lib.mjs';
import { checkPathSeparation } from './self_check.mjs';

const DEFAULT_SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JOB_REL = path.join('artifacts', 'job.json');
const REQUIRED_PART_SUFFIXES = ['transcript.json', 'summary.json'];

function nowIso() {
  return new Date().toISOString();
}

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/** 把来源（URL 或本地路径）折成安全的目录名。 */
export function slugifySource(source) {
  const raw = String(source || '').trim();
  let base = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      base = url.searchParams.get('v') || url.pathname.split('/').filter(Boolean).pop() || url.hostname;
    } catch {
      base = raw;
    }
  } else {
    base = path.basename(raw);
  }
  // 文件名里可能带 %（如「100%纯」）：decodeURIComponent 会抛 URIError，解不开就按原样用
  try {
    base = decodeURIComponent(base);
  } catch { /* keep raw */ }
  base = base
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return base || 'video-job';
}

/** 默认 work_dir：<work_root>/<slug>。 */
export function defaultWorkDir(workRoot, source, name = null) {
  const slug = String(name || '').trim() || slugifySource(source);
  return path.join(workRoot, slug);
}

/** 把 writer 命令模板里的占位符替换成实际值（供 --writer-cmd 使用）。 */
export function fillWriterCommand(template, context = {}) {
  const values = {
    task: context.task || '',
    part_id: context.partId || '',
    prompt_file: context.promptFile || '',
    work_dir: context.workDir || '',
    skill_root: context.skillRoot || ''
  };
  return String(template || '').replace(/\{(task|part_id|prompt_file|work_dir|skill_root)\}/g, (_, key) => values[key]);
}

function tailOf(res, maxLines = 8) {
  const text = [res.stderrTail, res.stdoutTail].filter(Boolean).join('\n').trim();
  return text.split('\n').slice(-maxLines).join(' | ').slice(-700);
}

/** 起一个子进程，把 stdout/stderr 同时写进作业日志，返回退出码与尾部输出。 */
function spawnPiped(cmd, args, { cwd = process.cwd(), env = {}, logPath = null, logger = null, label = null } = {}) {
  return new Promise((resolve) => {
    if (logger) void logger(`$ ${label || [cmd, ...args].join(' ')}`);
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, code: -1, stdoutTail: '', stderrTail: String(error.message || error) });
      return;
    }
    let stdoutTail = '';
    let stderrTail = '';
    const stream = logPath ? createWriteStream(logPath, { flags: 'a' }) : null;
    if (stream) stream.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      if (stream) stream.write(chunk);
      stdoutTail = (stdoutTail + chunk.toString()).slice(-8000);
    });
    child.stderr.on('data', (chunk) => {
      if (stream) stream.write(chunk);
      stderrTail = (stderrTail + chunk.toString()).slice(-8000);
    });
    child.on('error', (error) => {
      if (stream) stream.end();
      resolve({ ok: false, code: -1, stdoutTail, stderrTail: (stderrTail + String(error.message || error)).slice(-8000) });
    });
    child.on('close', (code) => {
      if (stream) stream.end();
      resolve({ ok: code === 0, code: code === null ? 1 : code, stdoutTail, stderrTail });
    });
  });
}

async function makeLogger(workDir, { echo = true } = {}) {
  const logDir = path.join(workDir, 'logs');
  await mkdir(logDir, { recursive: true });
  const logPath = path.join(logDir, 'job.log');
  const log = async (line) => {
    const stamped = `[${nowIso()}] ${line}`;
    await appendFile(logPath, `${stamped}\n`, 'utf8').catch(() => {});
    if (echo) process.stdout.write(`${stamped}\n`);
  };
  return { logPath, log };
}

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function acquireLock(workDir) {
  const lockPath = path.join(workDir, 'job.lock');
  try {
    const raw = await readFile(lockPath, 'utf8');
    const pid = Number(raw.trim());
    if (pidAlive(pid)) {
      throw new Error(`[JOB_RUNNING] 作业正在运行（pid=${pid}，锁文件 ${lockPath}）。先 status 看进度，或等它结束。`);
    }
  } catch (error) {
    if (String(error?.message || '').startsWith('[JOB_RUNNING]')) throw error;
  }
  await writeText(lockPath, String(process.pid));
  return async () => {
    try {
      const raw = await readFile(lockPath, 'utf8');
      if (Number(raw.trim()) === process.pid) await unlink(lockPath);
    } catch { /* 锁已经不在了 */ }
  };
}

/** 生成每段写作提示词（用 references/dispatch-template.md 填入本段参数）。 */
async function writeSegmentPrompts({ skillRoot, workDir, job, missingParts, template, profileCfg }) {
  const writingDir = path.join(workDir, 'artifacts', 'writing');
  await mkdir(writingDir, { recursive: true });
  const partsById = new Map((job.parts || []).map((part) => [part.part_id, part]));
  const skillFile = (rel) => path.join(skillRoot, rel);
  const prompts = [];

  for (const item of missingParts) {
    const part = partsById.get(item.part_id) || {};
    const values = {
      PART_ID: item.part_id,
      WORK_DIR: workDir,
      SOURCE_MEDIA: job.source_media || '',
      SEGMENT_START: String(part.start ?? ''),
      SEGMENT_END: String(part.end ?? ''),
      AUDIO_FILE: part.wav || path.join(workDir, 'artifacts', 'cut', `${item.part_id}.wav`),
      MEDIA_INFO: path.join(workDir, 'artifacts', 'media_info.json'),
      SUBTITLE_TRACK_OR_NULL: job.subtitle_track || 'null',
      GLOSSARY_PATH: skillFile('references/glossary.md'),
      CORRECTION_POLICY: skillFile('references/correction-policy.md'),
      DUAL_PATH_POLICY: skillFile('references/dual-path-policy.md'),
      WORKER_MANUAL: skillFile('sub-skills/segment-worker/SKILL.md'),
      PROFILE: job.profile || 'local-full',
      ASR_STRATEGY: job.asr_strategy || 'local_whisper',
      EXTRACT_FRAMES: String(profileCfg?.extract_frames !== false),
      OCR_FRAMES: String(profileCfg?.ocr_frames !== false)
    };
    let text = template;
    for (const [key, value] of Object.entries(values)) {
      text = text.replaceAll(`{{${key}}}`, value);
    }
    const promptFile = path.join(writingDir, `${item.part_id}.prompt.md`);
    await writeText(promptFile, text);
    item.prompt_file = promptFile;
    prompts.push(promptFile);
  }
  return prompts;
}

/** 生成成稿编辑层（notes.editorial.json）的写作提示词。 */
async function writeEditorialPrompt({ skillRoot, workDir }) {
  const writingDir = path.join(workDir, 'artifacts', 'writing');
  await mkdir(writingDir, { recursive: true });
  const promptFile = path.join(writingDir, 'editorial.prompt.md');
  const lines = [
    '你是 video-to-notes-layered 的成稿编辑（compose_notes 里的「编辑层」）。',
    '',
    `work_dir: ${workDir}`,
    `skill_root: ${skillRoot}`,
    '',
    '执行步骤：',
    `1. Read \`${path.join(skillRoot, 'functions', 'compose_notes.md')}\` 与 \`${path.join(skillRoot, 'references', 'note-schema.md')}\`（只需要「编辑层」的字段）。`,
    `2. Read \`${path.join(workDir, 'artifacts', 'sections.json')}\` 拿到小节大纲（id / 标题 / 起止时间）。`,
    `3. 需要核对内容时只读 \`${path.join(workDir, 'artifacts', 'notes.skeleton.json')}\` 或 \`${path.join(workDir, 'transcript.md')}\` 的对应区间，不要整份读入。`,
    `4. 写出编辑层 JSON：\`${path.join(workDir, 'artifacts', 'notes.editorial.json')}\`（title / summary / chapters / glossary / open_questions）。所有小节都要编进某一章，不能漏。`,
    '',
    '写完这个文件后停止；后台流水线会用 resume 继续 merge → render → verify → deliver。'
  ];
  await writeText(promptFile, `${lines.join('\n')}\n`);
  return promptFile;
}

/** 作业主循环：把状态机从前推进一步或推进到「等模型」/完成/失败。 */
export async function runJob({ workDir, skillRoot = DEFAULT_SKILL_ROOT, echo = true, writerCmd = null } = {}) {
  const jobFile = path.join(workDir, JOB_REL);
  const job = await readJson(jobFile);
  if (job.state === 'done') return job;

  const { log, logPath } = await makeLogger(workDir, { echo });
  const release = await acquireLock(workDir);
  const cfg = await loadConfig(skillRoot);
  const stages = job.stages_done || (job.stages_done = {});
  job.task_steps = job.task_steps || {};
  const effectiveWriterCmd = writerCmd || job.writer_cmd || cfg.background?.writer_cmd || null;

  const stageDone = (name) => Boolean(stages[name]);
  const scriptPath = (name) => path.join(skillRoot, 'scripts', name);
  const artifactsDir = path.join(workDir, 'artifacts');
  const cutDir = path.join(artifactsDir, 'cut');
  const mediaInfoPath = path.join(artifactsDir, 'media_info.json');
  const planPath = path.join(artifactsDir, 'plan.json');
  const execPlanPath = path.join(artifactsDir, 'execution_plan.json');
  const transcriptPath = path.join(artifactsDir, 'transcript.json');
  const skeletonPath = path.join(artifactsDir, 'notes.skeleton.json');
  const sectionsPath = path.join(artifactsDir, 'sections.json');
  const editorialPath = path.join(artifactsDir, 'notes.editorial.json');
  const notesContentPath = path.join(artifactsDir, 'notes.content.json');
  const verifyPath = path.join(artifactsDir, 'verify.json');
  const metricsPath = path.join(artifactsDir, 'metrics.json');
  const deliveryPath = path.join(artifactsDir, 'delivery_report.json');
  const notesMdPath = path.join(workDir, 'notes.md');

  const save = async (patch = {}) => {
    Object.assign(job, patch);
    job.updated_at = nowIso();
    await writeJson(jobFile, job);
  };
  const markDone = async (name, patch = {}) => {
    Object.assign(job, patch);
    stages[name] = nowIso();
    await save();
  };
  const fail = async (code, message, extra = {}) => {
    job.state = 'failed';
    job.error = { code, message, at: nowIso(), ...extra };
    await save();
    await log(`FAILED [${code}] ${message}`);
    return job;
  };
  const callNode = (scriptName, args) => spawnPiped(process.execPath, [scriptPath(scriptName), ...args], {
    cwd: skillRoot, logPath, logger: log
  });
  const callShell = (command) => spawnPiped('/bin/bash', ['-lc', command], {
    cwd: skillRoot, logPath, logger: log, label: command
  });
  // work_dir / skill_root 是每次调用都一样的值：调 writer 时统一兜底，避免模板里出现空串
  const runWriter = (context) => spawnPiped('/bin/bash', ['-lc', fillWriterCommand(effectiveWriterCmd, { workDir, skillRoot, ...context })], {
    cwd: skillRoot,
    logPath,
    logger: log,
    env: {
      V2N_JOB_WORK_DIR: workDir,
      V2N_JOB_TASK: context.task || '',
      V2N_JOB_PART_ID: context.partId || '',
      V2N_JOB_PROMPT_FILE: context.promptFile || '',
      V2N_SKILL_ROOT: skillRoot
    }
  });

  try {
    job.state = 'running';
    job.pid = process.pid;
    job.error = null;
    await save();

    // 0. 预检：不在后台提问，只检查前置条件是否已经就绪
    if (!stageDone('precheck')) {
      job.stage = 'precheck';
      if (cfg.onboarding?.completed !== true) {
        return await fail(
          'ONBOARDING_INCOMPLETE',
          '首次初始化对齐还没完成。后台作业不会自己提问：请先按 functions/self_check.md 用 ask_user 一次性对齐 6 项并跑 self_check.mjs --complete-onboarding，再重新 start。'
        );
      }
      const workRootCfg = expandHome(cfg.workspace?.work_root || '');
      if (!workRootCfg) {
        return await fail('WORK_ROOT_MISSING', 'workspace.work_root 未配置；先完成 onboarding，或用 --work-dir 指定作业目录。');
      }
      const libraryRoot = cfg.library?.root ? expandHome(cfg.library.root) : '';
      if (libraryRoot) {
        const sepCfg = checkPathSeparation(workRootCfg, libraryRoot);
        if (!sepCfg.ok) return await fail(sepCfg.code, sepCfg.message);
        const sepJob = checkPathSeparation(workDir, libraryRoot);
        if (!sepJob.ok) return await fail(sepJob.code, sepJob.message);
      }
      await log(`precheck ok: work_dir=${workDir} profile=${job.profile || cfg.active_profile || 'local-full'}`);
      await markDone('precheck');
    }

    // 1. resolve_source
    if (!stageDone('source')) {
      job.stage = 'source';
      const source = String(job.source || '').trim();
      if (!source) return await fail('SOURCE_MISSING', '作业缺少 source。');
      const isUrl = /^https?:\/\//i.test(source);
      let sourceMedia = job.source_media || null;
      let sourceInfo = null;
      if (isUrl) {
        const outDir = path.join(artifactsDir, 'source');
        const infoPath = path.join(outDir, 'source_info.json');
        const cachedMedia = path.join(outDir, 'source.mp4');
        if (!(await pathExists(infoPath)) || !(await pathExists(cachedMedia))) {
          const res = await callNode('download_media.mjs', ['--url', source, '--outdir', outDir]);
          if (!res.ok) return await fail('DOWNLOAD_FAILED', `下载失败：${tailOf(res)}`);
        }
        try { sourceInfo = await readJson(infoPath); } catch { sourceInfo = {}; }
        sourceMedia = sourceInfo.media || cachedMedia;
        if (!(await pathExists(sourceMedia))) return await fail('SOURCE_NOT_FOUND', `下载结束但找不到媒体文件：${sourceMedia}`);
      } else {
        sourceMedia = path.resolve(expandHome(source));
        if (!(await pathExists(sourceMedia))) return await fail('SOURCE_NOT_FOUND', `本地视频不存在：${sourceMedia}`);
      }
      const title = job.title || (sourceInfo && sourceInfo.title) || path.basename(sourceMedia).replace(/\.[^.]+$/, '');
      await markDone('source', { source_type: isUrl ? 'url' : 'path', source_media: sourceMedia, title });
      await log(`source resolved: ${sourceMedia}`);
    }

    // 2. probe
    if (!stageDone('probe')) {
      job.stage = 'probe';
      const res = await callNode('probe_media.mjs', ['--input', job.source_media, '--out', mediaInfoPath]);
      if (!res.ok) return await fail('PROBE_FAILED', `ffprobe 失败：${tailOf(res)}`);
      const info = await readJson(mediaInfoPath);
      if (!(Number(info.duration) > 0)) return await fail('PROBE_FAILED', '媒体时长为 0，无法处理。');
      if (info.has_audio === false) return await fail('NO_AUDIO_TRACK', '媒体没有音频轨，无法转写。');
      await markDone('probe', { duration: info.duration });
    }

    // 3. plan_segments
    if (!stageDone('plan')) {
      job.stage = 'plan';
      const res = await callNode('plan_segments.mjs', ['--media-info', mediaInfoPath, '--out', planPath]);
      if (!res.ok) return await fail('PLAN_FAILED', `切段规划失败：${tailOf(res)}`);
      await markDone('plan');
    }

    // 4. cut_audio
    if (!stageDone('cut')) {
      job.stage = 'cut';
      const args = ['--input', job.source_media, '--plan', planPath, '--media-info', mediaInfoPath, '--outdir', cutDir];
      if (job.source_type === 'url') args.push('--source-dir', path.join(artifactsDir, 'source'));
      const res = await callNode('cut_audio.mjs', args);
      if (!res.ok) return await fail('CUT_FAILED', `切片失败：${tailOf(res)}`);
      const manifest = await readJson(path.join(cutDir, 'cut_manifest.json'));
      const track = (manifest.subtitle_tracks || [])[0] || null;
      await markDone('cut', {
        subtitle_track: track ? track.json : null,
        parts: (manifest.parts || []).map((part) => ({
          part_id: part.part_id,
          start: part.start,
          end: part.end,
          wav: part.wav,
          clip: part.clip || null,
          clip_start: part.clip_start ?? null
        }))
      });
      await log(`cut ok: parts=${(manifest.parts || []).length} subtitle_track=${track ? track.json : '(none)'}`);
    }

    // 5. execution_adapter（后台只能跑命令规划路径）
    if (!stageDone('execution_plan')) {
      job.stage = 'execution_plan';
      const args = [
        '--plan', planPath, '--work-dir', workDir, '--supports-subagent', 'false',
        '--source-media', job.source_media, '--out', execPlanPath
      ];
      if (job.subtitle_track) args.push('--subtitle-track', job.subtitle_track);
      if (job.profile) args.push('--profile', job.profile);
      const res = await callNode('execution_adapter.mjs', args);
      if (!res.ok) return await fail('EXECUTION_PLAN_FAILED', `生成执行计划失败：${tailOf(res)}`);
      const execPlan = await readJson(execPlanPath);
      if (execPlan.mode === 'subagent') {
        return await fail('JOB_UNSUPPORTED_MODE', 'execution_plan 是 subagent 模式；后台作业只能跑 serial-batch / single-pass 的命令规划路径。');
      }
      await markDone('execution_plan', {
        execution_mode: execPlan.mode,
        profile: execPlan.profile || job.profile || cfg.active_profile || 'local-full',
        asr_strategy: execPlan.asr_strategy || null
      });
    }

    // 6. 跑 execution_plan.tasks[].commands[]，逐步记账，断点续跑跳过已完成步骤
    if (!stageDone('segment_commands')) {
      job.stage = 'segment_commands';
      const execPlan = await readJson(execPlanPath);
      const tasks = Array.isArray(execPlan.tasks) ? execPlan.tasks : [];
      if (!tasks.length) return await fail('JOB_NO_TASKS', '执行计划里没有 tasks（可能是分段计划为空或模式不对）。');
      const hashOf = (value) => createHash('sha1').update(String(value)).digest('hex');
      let total = 0;
      let skipped = 0;
      for (const task of tasks) {
        const commands = Array.isArray(task.commands) ? task.commands : [];
        await log(`[${task.part_id}] commands=${commands.length} start`);
        for (const command of commands) {
          total += 1;
          const key = `${task.part_id}:${command.step}`;
          const hash = hashOf(command.command);
          const previous = job.task_steps[key];
          if (previous && previous.hash === hash && previous.status === 'done') {
            skipped += 1;
            continue;
          }
          const startedAt = Date.now();
          const res = await callShell(command.command);
          const durationMs = Date.now() - startedAt;
          if (!res.ok) {
            job.task_steps[key] = { hash, status: 'failed', exit_code: res.code, duration_ms: durationMs, done_at: nowIso() };
            await save();
            return await fail(
              'JOB_STEP_FAILED',
              `${task.part_id} ${command.step} 退出码 ${res.code}：${tailOf(res)}`,
              { part_id: task.part_id, step: command.step }
            );
          }
          job.task_steps[key] = { hash, status: 'done', duration_ms: durationMs, done_at: nowIso() };
          await save();
          await log(`[${task.part_id}] ${command.step} ok (${(durationMs / 1000).toFixed(1)}s)`);
        }
      }
      const missingAsr = [];
      for (const part of job.parts || []) {
        const slim = path.join(cutDir, `${part.part_id}.asr.slim.json`);
        const asr = path.join(cutDir, `${part.part_id}.asr.json`);
        if (!(await pathExists(slim)) && !(await pathExists(asr))) missingAsr.push(`${part.part_id}.asr.json`);
      }
      if (missingAsr.length) {
        return await fail('JOB_OUTPUT_MISSING', `脚本链跑完但缺少转写产物：${missingAsr.join(', ')}`);
      }
      await markDone('segment_commands', { commands_total: total, commands_skipped: skipped });
      await log(`segment commands ok: ${total - skipped} ran, ${skipped} skipped (resume)`);
    }

    // 7. 模型写作交接点：各段的 transcript.json / summary.json
    const missingPartFiles = async () => {
      const missing = [];
      for (const part of job.parts || []) {
        const files = [];
        for (const suffix of REQUIRED_PART_SUFFIXES) {
          if (!(await pathExists(path.join(cutDir, `${part.part_id}.${suffix}`)))) files.push(`${part.part_id}.${suffix}`);
        }
        if (files.length) missing.push({ part_id: part.part_id, files });
      }
      return missing;
    };

    let missingParts = await missingPartFiles();
    if (missingParts.length) {
      job.stage = 'awaiting_model_writing';
      const template = await readFile(path.join(skillRoot, 'references', 'dispatch-template.md'), 'utf8');
      const profileName = job.profile || cfg.active_profile || 'local-full';
      const profileCfg = cfg.profiles?.[profileName] || {};
      const prompts = await writeSegmentPrompts({ skillRoot, workDir, job, missingParts, template, profileCfg });
      const handoff = {
        stage: 'awaiting_model_writing',
        missing: missingParts,
        prompts,
        how_to_resume: `node scripts/job_runner.mjs resume ${workDir}`
      };
      await save({ state: 'awaiting_model', handoff });
      await log(`awaiting model writing: ${missingParts.map((item) => item.part_id).join(', ')}`);
      if (effectiveWriterCmd) {
        await log('writer_cmd configured; running segment writer via hook');
        for (const item of missingParts) {
          const res = await runWriter({ task: 'segment', partId: item.part_id, promptFile: item.prompt_file });
          if (!res.ok) {
            return await fail('WRITER_FAILED', `writer_cmd 退出码 ${res.code}：${tailOf(res)}`, { part_id: item.part_id });
          }
        }
        missingParts = await missingPartFiles();
        if (missingParts.length) {
          return await fail('WRITER_INCOMPLETE', `writer_cmd 已返回但缺少产物：${missingParts.flatMap((item) => item.files).join(', ')}`);
        }
        await save({ state: 'running', handoff: null });
      } else {
        return job;
      }
    } else if (job.handoff?.stage === 'awaiting_model_writing') {
      await save({ state: 'running', handoff: null });
      await log('model writing detected; continuing');
    }

    // 8. stitch_transcript
    if (!stageDone('stitch')) {
      job.stage = 'stitch';
      const res = await callNode('stitch_transcript.mjs', [
        '--dir', cutDir,
        '--manifest', path.join(cutDir, 'cut_manifest.json'),
        '--out', transcriptPath,
        '--md', path.join(workDir, 'transcript.md'),
        '--media-info', mediaInfoPath
      ]);
      if (!res.ok) return await fail('STITCH_FAILED', `stitch_transcript 失败：${tailOf(res)}`);
      await markDone('stitch');
      await log('stitch ok');
    }

    // 9. compose_sections（骨架）
    if (!stageDone('compose_sections')) {
      job.stage = 'compose_sections';
      const args = ['--dir', cutDir, '--transcript', transcriptPath, '--media-info', mediaInfoPath, '--out', skeletonPath, '--outline', sectionsPath];
      if (job.title) args.push('--title', job.title);
      const res = await callNode('compose_sections.mjs', args);
      if (!res.ok) return await fail('COMPOSE_SECTIONS_FAILED', `compose_sections 失败：${tailOf(res)}`);
      await markDone('compose_sections');
      await log('compose_sections ok');
    }

    // 10. 模型写作交接点：成稿编辑层 notes.editorial.json
    if (!(await pathExists(editorialPath))) {
      job.stage = 'awaiting_model_editorial';
      const promptFile = await writeEditorialPrompt({ skillRoot, workDir });
      const handoff = {
        stage: 'awaiting_model_editorial',
        missing: ['artifacts/notes.editorial.json'],
        prompts: [promptFile],
        how_to_resume: `node scripts/job_runner.mjs resume ${workDir}`
      };
      await save({ state: 'awaiting_model', handoff });
      await log('awaiting model editorial: artifacts/notes.editorial.json');
      if (effectiveWriterCmd) {
        const res = await runWriter({ task: 'editorial', partId: '', promptFile });
        if (!res.ok) return await fail('WRITER_FAILED', `writer_cmd 退出码 ${res.code}：${tailOf(res)}`);
        if (!(await pathExists(editorialPath))) {
          return await fail('WRITER_INCOMPLETE', 'writer_cmd 已返回但未写出 artifacts/notes.editorial.json');
        }
        await save({ state: 'running', handoff: null });
      } else {
        return job;
      }
    } else if (job.handoff?.stage === 'awaiting_model_editorial') {
      await save({ state: 'running', handoff: null });
      await log('editorial detected; continuing');
    }

    // 11. merge_notes + render_output
    if (!stageDone('merge_notes')) {
      job.stage = 'merge_notes';
      const res = await callNode('merge_notes.mjs', ['--skeleton', skeletonPath, '--editorial', editorialPath, '--out', notesContentPath]);
      if (!res.ok) return await fail('MERGE_FAILED', `merge_notes 失败：${tailOf(res)}`);
      await markDone('merge_notes');
    }
    if (!stageDone('render_output')) {
      job.stage = 'render_output';
      const res = await callNode('render_output.mjs', ['--content', notesContentPath, '--media-info', mediaInfoPath, '--out', notesMdPath]);
      if (!res.ok) return await fail('RENDER_FAILED', `render_output 失败：${tailOf(res)}`);
      await markDone('render_output');
    }

    // 12. verify_notes（失败时退回 merge/render，改完 editorial 就能续跑）
    if (!stageDone('verify_notes')) {
      job.stage = 'verify_notes';
      const res = await callNode('verify_notes.mjs', [
        '--content', notesContentPath, '--transcript', transcriptPath,
        '--media-info', mediaInfoPath, '--summaries', cutDir, '--out', verifyPath
      ]);
      if (!res.ok) {
        let details = '';
        try {
          const verify = await readJson(verifyPath);
          details = (verify.errors || []).slice(0, 6).map((item) => `${item.code}: ${item.message}`).join(' | ');
        } catch { /* verify.json 没写出来就用 stderr */ }
        delete stages.merge_notes;
        delete stages.render_output;
        delete stages.verify_notes;
        await save();
        return await fail('VERIFY_FAILED', `校验失败（修 editorial 后 resume 会重跑 merge → render → verify）：${details || tailOf(res)}`, { verify_json: verifyPath });
      }
      await markDone('verify_notes');
      await log('verify ok');
    }

    // 13. measure_notes
    if (!stageDone('measure_notes')) {
      job.stage = 'measure_notes';
      const res = await callNode('measure_notes.mjs', [
        '--content', notesContentPath, '--transcript', transcriptPath,
        '--media-info', mediaInfoPath, '--summaries', cutDir, '--out', metricsPath
      ]);
      if (!res.ok) return await fail('MEASURE_FAILED', `measure_notes 失败：${tailOf(res)}`);
      await markDone('measure_notes');
    }

    // 14. deliver_output
    if (!stageDone('deliver_output')) {
      job.stage = 'deliver_output';
      const targets = job.targets
        || (cfg.delivery?.default_targets || ['local-markdown', 'archive-library']).join(',');
      const args = [
        '--work-dir', workDir,
        '--targets', String(targets),
        '--title', job.title || path.basename(workDir),
        '--source', String(job.source || ''),
        '--duration', String(job.duration || ''),
        '--out', deliveryPath
      ];
      const libRoot = cfg.library?.root ? expandHome(cfg.library.root) : null;
      if (libRoot) args.push('--root', libRoot);
      const res = await callNode('deliver_output.mjs', args);
      if (!res.ok) return await fail('DELIVERY_FAILED', `deliver_output 失败：${tailOf(res)}`);
      let delivery = null;
      try { delivery = await readJson(deliveryPath); } catch { /* 交付报告缺失不致命 */ }
      await markDone('deliver_output', {
        delivery: delivery ? { ok: delivery.ok, targets: delivery.targets, results: delivery.results } : null
      });
      await log('deliver_output ok');
    }

    job.state = 'done';
    job.stage = 'done';
    job.finished_at = nowIso();
    job.handoff = null;
    job.error = null;
    job.result = {
      notes_md: notesMdPath,
      transcript_md: path.join(workDir, 'transcript.md'),
      verify_json: verifyPath,
      metrics_json: metricsPath,
      delivery_report: deliveryPath
    };
    await save();
    await log('job done');
    return job;
  } catch (error) {
    return await fail('JOB_ERROR', error.message || String(error));
  } finally {
    await release();
  }
}

function formatJobSummary(job) {
  const lines = [
    `job: ${job.job_id}`,
    `state: ${job.state}${job.stage ? ` (${job.stage})` : ''}`,
    `work_dir: ${job.work_dir}`,
    `log: ${path.join(job.work_dir, 'logs', 'job.log')}`
  ];
  if (job.title) lines.push(`title: ${job.title}`);
  if (job.error) lines.push(`error: [${job.error.code}] ${job.error.message}`);
  if (job.state === 'failed') lines.push(`next: node scripts/job_runner.mjs resume ${job.work_dir}（修掉上面的原因后重试；已完成步骤会跳过）`);
  if (job.state === 'awaiting_model' && job.handoff) {
    lines.push(`handoff: ${job.handoff.stage}`);
    for (const item of job.handoff.missing || []) {
      if (typeof item === 'string') lines.push(`  missing: ${item}`);
      else lines.push(`  ${item.part_id}: ${item.files.join(', ')}${item.prompt_file ? `  (prompt: ${item.prompt_file})` : ''}`);
    }
    if (job.handoff.how_to_resume) lines.push(`next: ${job.handoff.how_to_resume}`);
  }
  return lines.join('\n');
}

function parseCli(argv) {
  const args = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq > 0) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i += 1; }
  }
  return { args, positional };
}

async function listJobs(workRoot) {
  const jobs = [];
  let entries = [];
  try {
    entries = await readdir(workRoot, { withFileTypes: true });
  } catch {
    return jobs;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const jobFile = path.join(workRoot, entry.name, JOB_REL);
    try {
      jobs.push(await readJson(jobFile));
    } catch { /* 不是作业目录 */ }
  }
  jobs.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  return jobs;
}

async function resolveJobDir(ref, skillRoot) {
  const key = String(ref || '').trim();
  if (!key) throw new Error('[MISSING_ARG] 需要 <job_dir|job_id>');
  const asDir = path.resolve(expandHome(key));
  if (await pathExists(path.join(asDir, JOB_REL))) return asDir;
  if (path.basename(asDir) === 'job.json') {
    const dir = path.dirname(path.dirname(asDir));
    if (await pathExists(path.join(dir, JOB_REL))) return dir;
  }
  const cfg = await loadConfig(skillRoot);
  const workRoot = expandHome(cfg.workspace?.work_root || '');
  if (workRoot) {
    const jobs = await listJobs(workRoot);
    const hit = jobs.find((job) => job.job_id === key || path.basename(job.work_dir || '') === key || job.work_dir === asDir);
    if (hit && hit.work_dir) return hit.work_dir;
  }
  throw new Error(`[JOB_NOT_FOUND] 找不到作业 "${key}"：传 <work_dir> 路径或 job_id 都可以（work_root=${workRoot || '未配置'}）。`);
}

async function cmdStart(args, positional, skillRoot) {
  const source = args.source && args.source !== true ? String(args.source) : '';
  if (!source) throw new Error('[MISSING_ARG] --source is required');
  const cfg = await loadConfig(skillRoot);
  const workRoot = expandHome(String(args['work-root'] || cfg.workspace?.work_root || ''));
  let workDir;
  if (args['work-dir'] && args['work-dir'] !== true) {
    workDir = path.resolve(expandHome(String(args['work-dir'])));
  } else {
    if (!workRoot) throw new Error('[WORK_ROOT_MISSING] workspace.work_root 未配置：先完成初始化对齐，或用 --work-dir 指定作业目录。');
    const base = defaultWorkDir(workRoot, source, args.name && args.name !== true ? String(args.name) : null);
    workDir = await pickWorkDir(base, source);
  }
  const jobFile = path.join(workDir, JOB_REL);
  if (await pathExists(jobFile)) {
    const existing = await readJson(jobFile);
    if (args.json) process.stdout.write(`${JSON.stringify(existing, null, 2)}\n`);
    else process.stdout.write(`${formatJobSummary(existing)}\n`);
    return;
  }
  const writerCmd = args['writer-cmd'] && args['writer-cmd'] !== true
    ? String(args['writer-cmd'])
    : (cfg.background?.writer_cmd || null);
  const job = {
    schema_version: 1,
    job_id: path.basename(workDir),
    source,
    source_type: /^https?:\/\//i.test(source) ? 'url' : 'path',
    title: args.title && args.title !== true ? String(args.title) : null,
    profile: args.profile && args.profile !== true ? String(args.profile) : null,
    targets: args.targets && args.targets !== true ? String(args.targets) : null,
    writer_cmd: writerCmd,
    work_dir: workDir,
    skill_root: skillRoot,
    state: 'queued',
    stage: 'precheck',
    pid: null,
    created_at: nowIso(),
    updated_at: nowIso(),
    stages_done: {},
    task_steps: {},
    error: null
  };
  await writeJson(jobFile, job);
  await mkdir(path.join(workDir, 'logs'), { recursive: true });

  if (args.foreground) {
    const result = await runJob({ workDir, skillRoot, echo: !args.json, writerCmd });
    if (args.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(`${formatJobSummary(result)}\n`);
    if (result.state === 'failed') process.exitCode = 1;
    return;
  }

  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '_run', '--job-dir', workDir], {
    cwd: skillRoot,
    detached: true,
    stdio: 'ignore',
    env: { ...process.env }
  });
  child.unref();
  // 子进程一起来就会自己写 job.json；只有「还没被动过」时才由父进程补 pid，避免盖掉它的进度
  let fresh = job;
  try {
    const current = await readJson(jobFile);
    if (current.state === 'queued') {
      current.pid = child.pid || null;
      current.state = 'running';
      current.updated_at = nowIso();
      await writeJson(jobFile, current);
    }
    fresh = current;
  } catch {
    job.pid = child.pid || null;
    job.state = 'running';
    job.updated_at = nowIso();
    await writeJson(jobFile, job);
    fresh = job;
  }
  if (args.json) process.stdout.write(`${JSON.stringify({ ...fresh, detached: true }, null, 2)}\n`);
  else {
    process.stdout.write(`[JOB] started in background pid=${child.pid} job=${job.job_id}\n`);
    process.stdout.write(`${formatJobSummary(fresh)}\n`);
  }
}

async function pickWorkDir(base, source) {
  if (!(await pathExists(base))) return base;
  const existingJob = path.join(base, JOB_REL);
  if (await pathExists(existingJob)) {
    try {
      const existing = await readJson(existingJob);
      if (existing.source === source) return base; // 同一个来源：复用已有作业（start 会打印现状）
    } catch { /* 坏作业目录：下面改用序号目录 */ }
  }
  for (let i = 2; i < 500; i += 1) {
    const candidate = `${base}-${i}`;
    if (!(await pathExists(candidate))) return candidate;
    try {
      const existing = await readJson(path.join(candidate, JOB_REL));
      if (existing.source === source) return candidate;
    } catch { /* continue */ }
  }
  throw new Error('[WORK_DIR_CONFLICT] 找不到可用的作业目录名，请用 --name 或 --work-dir 指定。');
}

async function cmdResume(args, positional, skillRoot) {
  const ref = positional[0] || (args.job && args.job !== true ? String(args.job) : '');
  const workDir = await resolveJobDir(ref, skillRoot);
  const jobFile = path.join(workDir, JOB_REL);
  let job = await readJson(jobFile);
  if (job.state === 'done') {
    if (args.json) process.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
    else process.stdout.write(`${formatJobSummary(job)}\n`);
    return;
  }
  if (args['writer-cmd'] && args['writer-cmd'] !== true) {
    job = { ...job, writer_cmd: String(args['writer-cmd']) };
    await writeJson(jobFile, job);
  }
  if (args.detach) {
    if (!pidAlive(Number(job.pid))) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '_run', '--job-dir', workDir], {
        cwd: skillRoot, detached: true, stdio: 'ignore', env: { ...process.env }
      });
      child.unref();
      let fresh = job;
      try {
        const current = await readJson(jobFile);
        if (current.state === 'awaiting_model' || current.state === 'failed' || current.state === 'queued') {
          current.pid = child.pid || current.pid;
          current.state = 'running';
          current.updated_at = nowIso();
          await writeJson(jobFile, current);
        }
        fresh = current;
      } catch { /* 作业文件读不到就按内存里的状态报 */ }
      job = fresh;
    }
    if (args.json) process.stdout.write(`${JSON.stringify({ ...job, detached: true }, null, 2)}\n`);
    else process.stdout.write(`[JOB] resumed in background pid=${job.pid} job=${job.job_id}\n`);
    return;
  }
  const result = await runJob({ workDir, skillRoot, echo: !args.json, writerCmd: job.writer_cmd || null });
  if (args.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(`${formatJobSummary(result)}\n`);
  if (result.state === 'failed') process.exitCode = 1;
}

async function cmdStatus(args, positional, skillRoot) {
  if (positional[0]) {
    const workDir = await resolveJobDir(positional[0], skillRoot);
    const job = await readJson(path.join(workDir, JOB_REL));
    if (args.json) process.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
    else process.stdout.write(`${formatJobSummary(job)}\n`);
    return;
  }
  const cfg = await loadConfig(skillRoot);
  const workRoot = expandHome(cfg.workspace?.work_root || '');
  const jobs = workRoot ? await listJobs(workRoot) : [];
  if (args.json) {
    process.stdout.write(`${JSON.stringify(jobs, null, 2)}\n`);
    return;
  }
  if (!jobs.length) {
    process.stdout.write('no jobs\n');
    return;
  }
  for (const job of jobs) {
    process.stdout.write(`${job.state}\t${job.stage || '-'}\t${job.job_id}\t${job.title || ''}\t${job.updated_at || ''}\n`);
  }
}

async function cmdLogs(args, positional, skillRoot) {
  const ref = positional[0];
  if (!ref) throw new Error('[MISSING_ARG] 需要 <job_dir|job_id>');
  const workDir = await resolveJobDir(ref, skillRoot);
  const logPath = path.join(workDir, 'logs', 'job.log');
  let text = '';
  try {
    text = await readFile(logPath, 'utf8');
  } catch {
    process.stdout.write('(no log yet)\n');
    return;
  }
  let defaultTail = 50;
  try {
    const cfg = await loadConfig(skillRoot);
    defaultTail = Number(cfg.background?.log_tail_lines) || 50;
  } catch { /* 配置读不到就按 50 行 */ }
  const tail = Number(args.tail || defaultTail);
  const lines = text.split('\n');
  process.stdout.write(`${lines.slice(-Math.max(1, tail)).join('\n').replace(/\n+$/, '')}\n`);
}

function usage() {
  return [
    '后台作业执行器：把确定性流水线跑在后台，到模型写作边界停下来等交接。',
    '',
    '用法：',
    '  node scripts/job_runner.mjs start --source <url|path> [--name <目录名>] [--title <标题>]',
    '       [--profile <预设>] [--targets <出口列表>] [--writer-cmd "<shell 模板>"]',
    '       [--work-dir <作业目录>] [--foreground] [--json]',
    '  node scripts/job_runner.mjs status [<job_dir|job_id>] [--json]',
    '  node scripts/job_runner.mjs logs <job_dir|job_id> [--tail N]',
    '  node scripts/job_runner.mjs resume <job_dir|job_id> [--detach] [--json]',
    '',
    'writer_cmd 占位符：{task} {part_id} {prompt_file} {work_dir} {skill_root}',
    '（也可读环境变量 V2N_JOB_WORK_DIR / V2N_JOB_TASK / V2N_JOB_PART_ID / V2N_JOB_PROMPT_FILE / V2N_SKILL_ROOT）'
  ].join('\n');
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { args, positional } = parseCli(rest);
  const skillRoot = skillRootFrom(import.meta.url);
  if (!command || command === 'help' || command === '--help' || command === '-h' || args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (command === 'start') return cmdStart(args, positional, skillRoot);
  if (command === 'resume') return cmdResume(args, positional, skillRoot);
  if (command === 'status' || command === 'list') return cmdStatus(args, positional, skillRoot);
  if (command === 'logs') return cmdLogs(args, positional, skillRoot);
  if (command === '_run') {
    const rawJobDir = args['job-dir'] && args['job-dir'] !== true ? String(args['job-dir']) : '';
    if (!rawJobDir) throw new Error('[MISSING_ARG] --job-dir is required');
    const workDir = path.resolve(rawJobDir);
    const job = await runJob({ workDir, skillRoot, echo: false });
    process.exitCode = job.state === 'failed' ? 1 : 0;
    return;
  }
  throw new Error(`[UNKNOWN_COMMAND] 未知子命令：${command}`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
