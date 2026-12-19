#!/usr/bin/env node
/**
 * self_check.mjs — 首次使用本 skill 时的环境体检与初始化对齐（Onboarding Gate）。
 *
 * 检查项：
 *   1) 基础工具：node / ffmpeg / ffprobe / tesseract(+语言包) / yt-dlp / python / faster-whisper / ctranslate2
 *   2) GPU：做一次真实推理（加载 smallest 模型 + 转写 1 秒合成音频）
 *   3) 路径与登录态：workspace.work_root 与 library.root 是否已配置、是否分离且可写；download.cookies_file 是否可读
 *   4) 新手引导状态（onboarding）：model / profile / work_root / library_root / cookies_file / delivery 是否已对齐
 *
 * 首次运行（状态戳不存在/过期，或 onboarding 未完成）才需要跑；之后每次都会读到戳并跳过。
 *
 * 用法：
 *   node scripts/self_check.mjs            # 首次使用 / 过期时自动跑
 *   node scripts/self_check.mjs --force    # 强制重跑
 *   node scripts/self_check.mjs --json     # 只输出 JSON
 *   node scripts/self_check.mjs --model small --work-root ~/videos --library-root ~/Documents/视频笔记库 --complete-onboarding
 */
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { parseArgs, run, loadConfig, skillRootFrom, sameFile, resolveStateDir } from './lib.mjs';
import { findTool } from './find_tool.mjs';

const MIN_NODE_MAJOR = 20;

export function expandUserPath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  if (targetPath === '~') return os.homedir();
  if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
    return path.join(os.homedir(), targetPath.slice(2));
  }
  return targetPath;
}

export function checkPathSeparation(workRoot, libraryRoot) {
  if (!workRoot || !libraryRoot) return { ok: true, reason: '' };
  const resolvedWork = path.resolve(expandUserPath(workRoot));
  const resolvedLib = path.resolve(expandUserPath(libraryRoot));
  if (resolvedWork === resolvedLib) {
    return {
      ok: false,
      code: 'WORK_EQUALS_LIBRARY',
      message: `临时工作区 work_root (${resolvedWork}) 不能与知识库 library.root 相同，否则会在库内产生中间文件。`
    };
  }
  const rel = path.relative(resolvedLib, resolvedWork);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return {
      ok: false,
      code: 'WORK_INSIDE_LIBRARY',
      message: `临时工作区 work_root (${resolvedWork}) 不应放在知识库 library.root (${resolvedLib}) 内部，请将工作区独立到库外（如 ~/videos）。`
    };
  }
  return { ok: true, reason: '' };
}

export async function checkPathWritable(targetPath) {
  if (!targetPath) return { ok: false, exists: false, message: '未配置路径' };
  const resolved = path.resolve(expandUserPath(targetPath));
  let probe = resolved;
  let exists = false;
  try {
    await access(probe, fsConstants.F_OK);
    exists = true;
  } catch {
    probe = path.dirname(resolved);
  }
  try {
    await access(probe, fsConstants.W_OK | fsConstants.R_OK);
    return { ok: true, exists, path: resolved };
  } catch (error) {
    return { ok: false, exists, path: resolved, message: `路径不可读写：${resolved} (${error.message})` };
  }
}

export function evaluateOnboarding(config = {}, modelConfirmed = false) {
  const missing = [];
  if (!modelConfirmed) {
    missing.push({
      key: 'whisper.model',
      label: '转写模型',
      current: config.whisper?.model || null,
      required: true
    });
  }
  if (!config.workspace?.work_root) {
    missing.push({
      key: 'workspace.work_root',
      label: '临时工作区根目录（存放下载源与中间产物）',
      default_value: config.workspace?.default_work_root || '~/videos',
      required: true
    });
  }
  if (!config.library?.root) {
    missing.push({
      key: 'library.root',
      label: '知识库归档根目录',
      default_value: config.library?.default_root || '~/Documents/视频笔记库',
      required: true
    });
  }
  const onboardingDone = Boolean(config.onboarding?.completed);
  if (!onboardingDone) {
    if (!config.download?.cookies_file && !config.download?.cookies_from_browser) {
      missing.push({
        key: 'download.cookies_file',
        label: 'B站/YouTube 登录态 cookies.txt 路径（可选，不配则只能下 720P 且无 CC 字幕）',
        default_value: null,
        required: false
      });
    }
    missing.push({
      key: 'active_profile',
      label: '算力预设 Profile（local-full / cloud-server / local-lite / mac-silicon）',
      current: config.active_profile || 'local-full',
      required: false
    });
    missing.push({
      key: 'delivery.default_targets',
      label: '默认交付出口与飞书适配器（lark-cli / host-plugin）',
      current: config.delivery?.default_targets || ['local-markdown', 'archive-library'],
      feishu_adapter: config.delivery?.feishu?.adapter || 'lark-cli',
      required: false
    });
  }
  const requiredMissing = missing.some((item) => item.required) || !onboardingDone;
  return {
    completed: onboardingDone && !missing.some((item) => item.required),
    onboarding_required: requiredMissing,
    missing_items: missing
  };
}

async function firstLine(text) {
  return String(text || '').split('\n').find((line) => line.trim()) || '';
}

async function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  return {
    ok: major >= MIN_NODE_MAJOR,
    version: process.versions.node,
    message: major >= MIN_NODE_MAJOR ? '' : `需要 Node >= ${MIN_NODE_MAJOR}`
  };
}

async function checkBinary(name, args = ['--version']) {
  const res = await run(name, args);
  const line = await firstLine(res.stdout || res.stderr);
  return { ok: res.ok, version: line.trim(), path: name };
}

async function checkTesseract() {
  const res = await run('tesseract', ['--version']);
  if (!res.ok) return { ok: false, version: '', langs: [], message: '未安装 tesseract' };
  const langRes = await run('tesseract', ['--list-langs']);
  const langs = String(langRes.stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.includes('List of available languages'));
  const line = await firstLine(res.stdout || res.stderr);
  const need = ['chi_sim', 'eng'];
  const missing = need.filter((code) => !langs.includes(code));
  return {
    ok: missing.length === 0,
    version: line.trim(),
    langs,
    missing,
    message: missing.length ? `缺语言包：${missing.join(', ')}` : ''
  };
}

async function checkPythonProbe(pythonCmd, targetModel) {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'self_check.py');
  const env = { ...process.env };
  if (targetModel) env.V2N_PROBE_TARGET_MODEL = String(targetModel);
  const res = await run(pythonCmd, [script], { env });
  if (!res.ok) {
    return { ok: false, error: String(res.stderr || res.stdout || '').trim().slice(0, 500) };
  }
  const text = String(res.stdout || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: 'self_check.py 没有输出 JSON' };
  try {
    return { ok: true, report: JSON.parse(text.slice(start, end + 1)) };
  } catch (error) {
    return { ok: false, error: `JSON 解析失败：${error.message}` };
  }
}

/**
 * 按实测资源给模型建议。
 *
 * 目标运行环境是 1 核 / 3GB 的小服务器 —— 那个配置用 small（已实测）。
 * 别的配置不替使用者拍板，只给建议，最终由使用者确认。
 */
export function recommendModel(resources = {}, cuda = {}, options = {}) {
  const cpu = Number(resources.cpu_count || 1);
  const ram = Number(resources.ram_gb || 0);
  const hasGpu = Number(cuda.driver_devices || 0) > 0 && cuda.probe === 'ok';

  let recommended = 'small';
  let reason = '';
  if (hasGpu && ram >= 8) {
    recommended = 'large-v3';
    reason = `有可用 GPU 与 ${ram}GB 内存`;
  } else if (cpu >= 8 && ram >= 16) {
    recommended = 'large-v3';
    reason = `${cpu} 核 / ${ram}GB 内存`;
  } else if (cpu >= 4 && ram >= 8) {
    recommended = 'medium';
    reason = `${cpu} 核 / ${ram}GB 内存`;
  } else if (cpu >= 1 && ram >= 3) {
    recommended = 'small';
    reason = `${cpu} 核 / ${ram}GB 内存`;
  } else {
    recommended = 'base';
    reason = `${cpu} 核 / ${ram}GB 内存 —— 资源紧张`;
  }

  const list = Object.entries(options)
    .filter(([key]) => !key.startsWith('_'))
    .map(([id, value]) => ({
      id,
      fit: (value && value.fit) || '',
      note: (value && value.note) || '',
      recommended: id === recommended
    }));

  return { recommended, reason, cpu, ram_gb: ram, has_gpu: hasGpu, options: list };
}

/** 把选定的模型写回配置（whisper.model），供后续所有转写使用。 */
export async function writeModelToConfig(skillRoot, model) {
  return writeOnboardingToConfig(skillRoot, { model });
}

/** 将首次初始化对齐的配置一次性写回 references/pipeline-config.json。 */
export async function writeOnboardingToConfig(skillRoot, updates = {}) {
  const configPath = path.join(skillRoot, 'references', 'pipeline-config.json');
  const raw = await readFile(configPath, 'utf8');
  const config = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);

  // 写入前先校验路径隔离：不允许把 work_root 写进 library.root（或写成同一个目录）。
  const nextWorkRoot = updates.workRoot !== undefined ? updates.workRoot : config.workspace?.work_root;
  const nextLibraryRoot = updates.libraryRoot !== undefined ? updates.libraryRoot : config.library?.root;
  if (nextWorkRoot && nextLibraryRoot) {
    const sep = checkPathSeparation(nextWorkRoot, nextLibraryRoot);
    if (!sep.ok) {
      throw new Error(`[${sep.code}] ${sep.message}`);
    }
  }

  if (updates.model) {
    config.whisper = { ...(config.whisper || {}), model: updates.model };
  }
  if (updates.profile) {
    config.active_profile = updates.profile;
  }
  if (updates.workRoot) {
    config.workspace = { ...(config.workspace || {}), work_root: updates.workRoot };
  }
  if (updates.libraryRoot) {
    config.library = { ...(config.library || {}), root: updates.libraryRoot };
  }
  if (updates.cookiesFile !== undefined) {
    const val = updates.cookiesFile === 'none' || updates.cookiesFile === '' ? null : updates.cookiesFile;
    config.download = { ...(config.download || {}), cookies_file: val };
  }
  if (updates.targets) {
    const list = Array.isArray(updates.targets)
      ? updates.targets
      : String(updates.targets).split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length) {
      config.delivery = {
        ...(config.delivery || {}),
        default_targets: list,
        // 让 delivery.feishu.enabled 真正成为「本次对齐结果」的一部分：默认出口含 feishu-doc 才开启。
        feishu: { ...(config.delivery?.feishu || {}), enabled: list.includes('feishu-doc') }
      };
    }
  }
  if (updates.feishuAdapter || updates.feishuFolder !== undefined) {
    const prevFeishu = config.delivery?.feishu || {};
    config.delivery = {
      ...(config.delivery || {}),
      feishu: {
        ...prevFeishu,
        ...(updates.feishuAdapter ? { adapter: updates.feishuAdapter } : {}),
        ...(updates.feishuFolder !== undefined ? { target_folder: updates.feishuFolder || null } : {})
      }
    };
  }
  if (updates.completeOnboarding) {
    config.onboarding = {
      ...(config.onboarding || {}),
      completed: true,
      completed_at: new Date().toISOString(),
      version: config.onboarding?.version || 1
    };
  }

  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return config;
}

async function readStamp(stateDir) {
  try {
    const raw = await readFile(path.join(stateDir, 'selfcheck.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function stampFresh(stamp, maxAgeDays) {
  if (!stamp || !stamp.checked_at) return false;
  const age = (Date.now() - new Date(stamp.checked_at).getTime()) / 86400000;
  return Number.isFinite(age) && age < maxAgeDays;
}

/**
 * 退出码：0 通过 ｜ 1 有致命错误 ｜ 2 环境没问题但等使用者完成首次初始化对齐。
 * 有致命错误时必须是 1 —— 退出码 2 只表示「环境没问题，等人拍板」，不能盖掉错误。
 */
export function resolveExitCode({ errorCount = 0, modelConfirmationRequired = false, onboardingRequired = false } = {}) {
  if (Number(errorCount) > 0) return 1;
  if (modelConfirmationRequired || onboardingRequired) return 2;
  return 0;
}

/** 何时可以跳过体检：只有「上一次真的通过（ok=true）」且各项条件都满足时才复用。
 *  之前漏了 ok 检查，会把 fail 的体检结果也缓存 30 天当成已通过。 */
export function shouldSkipSelfCheck({ existing = null, maxAgeDays = 30, modelConfirmed = false, onboardingRequired = true } = {}) {
  return Boolean(existing && existing.ok === true && stampFresh(existing, maxAgeDays) && modelConfirmed && !onboardingRequired);
}

export async function runSelfCheck({
  skillRoot,
  config = {},
  force = false,
  chooseModel = null,
  onboardingUpdates = null
}) {
  const selfCfg = config.self_check || {};
  const maxAgeDays = Number(selfCfg.max_age_days ?? 30);
  const stateDir = await resolveStateDir(skillRoot, selfCfg.state_dir);
  const stampPath = path.join(stateDir, 'selfcheck.json');

  const hasUpdates = Boolean(chooseModel) || (onboardingUpdates && Object.keys(onboardingUpdates).length > 0);
  if (hasUpdates) {
    config = await writeOnboardingToConfig(skillRoot, {
      ...(onboardingUpdates || {}),
      ...(chooseModel ? { model: chooseModel } : {})
    });
    force = true;
  }
  const configuredModel = (config.whisper || {}).model || 'small';

  const existing = await readStamp(stateDir);
  const modelConfirmed = Boolean(chooseModel || onboardingUpdates?.model)
    || Boolean(existing && existing.model_confirmed && existing.model === configuredModel);
  const onboardingStatus = evaluateOnboarding(config, modelConfirmed);

  if (!force && !hasUpdates && shouldSkipSelfCheck({ existing, maxAgeDays, modelConfirmed, onboardingRequired: onboardingStatus.onboarding_required })) {
    return {
      skipped: true,
      reason: `环境自检与初始化 ${existing.checked_at} 已通过（${maxAgeDays} 天内免复检）`,
      state_dir: stateDir,
      stamp_path: stampPath,
      stamp: existing,
      model: configuredModel,
      model_confirmation_required: false,
      onboarding_required: false,
      onboarding_status: onboardingStatus,
      errors: [],
      warnings: []
    };
  }

  const errors = [];
  const warnings = [];
  const checks = {};
  let recommendation = { recommended: configuredModel, reason: '未探测', cpu: null, ram_gb: null, has_gpu: false, options: [] };

  checks.node = await checkNode();
  if (!checks.node.ok) errors.push({ code: 'NODE_TOO_OLD', message: checks.node.message });

  checks.ffmpeg = await checkBinary('ffmpeg', ['-version']);
  if (!checks.ffmpeg.ok) {
    errors.push({ code: 'FFMPEG_MISSING', message: '缺少 ffmpeg，音频切片与抽帧都无法进行。' });
  }

  checks.ffprobe = await checkBinary('ffprobe', ['-version']);
  if (!checks.ffprobe.ok) {
    errors.push({ code: 'FFPROBE_MISSING', message: '缺少 ffprobe，无法读取媒体信息。' });
  }

  checks.tesseract = await checkTesseract();
  if (!checks.tesseract.ok) {
    const message = checks.tesseract.message || 'tesseract 不可用，画面 OCR 会失效';
    if (selfCfg.require_tesseract) errors.push({ code: 'TESSERACT_MISSING', message });
    else warnings.push({ code: 'TESSERACT_MISSING', message });
  }

  const ytdlp = findTool('yt-dlp');
  checks.yt_dlp = { ok: Boolean(ytdlp), path: ytdlp || '' };
  if (!ytdlp) {
    const message = '未找到 yt-dlp，只有处理视频链接时才需要（本地文件不影响）。';
    if (selfCfg.require_ytdlp) errors.push({ code: 'YTDLP_MISSING', message });
    else warnings.push({ code: 'YTDLP_MISSING', message });
  }

  // 路径与登录态检查（防止工作区与知识库混用、路径不可写或 cookies_file 失效）
  const workRoot = config.workspace?.work_root || null;
  const libraryRoot = config.library?.root || null;
  const sepCheck = checkPathSeparation(workRoot, libraryRoot);
  checks.path_separation = sepCheck;
  if (!sepCheck.ok) {
    // 物理隔离是硬约束：work_root 与 library.root 相同 / 互相包含时视为致命错误，不写「通过」的状态戳。
    errors.push({ code: sepCheck.code, message: sepCheck.message });
  }
  if (workRoot) {
    checks.work_root = await checkPathWritable(workRoot);
    if (!checks.work_root.ok) {
      warnings.push({ code: 'WORK_ROOT_NOT_WRITABLE', message: checks.work_root.message });
    }
  }
  if (libraryRoot) {
    checks.library_root = await checkPathWritable(libraryRoot);
    if (!checks.library_root.ok) {
      warnings.push({ code: 'LIBRARY_ROOT_NOT_WRITABLE', message: checks.library_root.message });
    }
  }
  const cookiesFile = config.download?.cookies_file || null;
  if (cookiesFile) {
    const resolvedCookies = path.resolve(expandUserPath(cookiesFile));
    try {
      await access(resolvedCookies, fsConstants.R_OK);
      checks.cookies_file = { ok: true, path: resolvedCookies };
    } catch {
      checks.cookies_file = { ok: false, path: resolvedCookies };
      warnings.push({
        code: 'COOKIES_FILE_MISSING',
        message: `配置的 cookies_file 不存在或不可读：${resolvedCookies}（下载 B 站将退回 720P 且无 CC 字幕）。`
      });
    }
  } else {
    checks.cookies_file = { ok: false, configured: false };
  }

  const pythonCandidates = [config.whisper?.python, 'python', 'python3', 'py'].filter(Boolean);
  let pythonCmd = null;
  for (const candidate of [...new Set(pythonCandidates)]) {
    const res = await run(candidate, ['--version']);
    if (res.ok) { pythonCmd = candidate; break; }
  }
  if (!pythonCmd) {
    errors.push({
      code: 'PYTHON_MISSING',
      message: '找不到 python 解释器，本地 faster-whisper 无法运行。'
    });
    checks.python = { ok: false, version: '', executable: '' };
  } else {
    const ver = await run(pythonCmd, ['--version']);
    checks.python = {
      ok: true,
      version: (ver.stdout || ver.stderr || '').trim(),
      executable: pythonCmd
    };
    const probe = await checkPythonProbe(pythonCmd, configuredModel);
    checks.python_probe = probe.ok ? probe.report : { error: probe.error };
    if (!probe.ok) {
      errors.push({ code: 'PYTHON_PROBE_FAILED', message: `python 侧体检失败：${probe.error}` });
    } else {
      const report = probe.report;
      checks.resources = report.resources || {};
      if (!report.faster_whisper?.ok) {
        errors.push({
          code: 'FASTER_WHISPER_MISSING',
          message: `未安装 faster-whisper（${report.faster_whisper?.version || ''}）。`
        });
      }
      const cuda = report.cuda || {};
      if (cuda.probe === 'ok') {
        checks.device = 'cuda';
        checks.compute_type = cuda.compute_type || 'float16';
      } else {
        checks.device = 'cpu';
        checks.compute_type = 'int8';
        if (cuda.driver_devices > 0) {
          warnings.push({
            code: 'GPU_PROBE_FAILED',
            message:
              `有 ${cuda.driver_devices} 张可见 GPU，但真实推理失败：${cuda.error || '未知原因'}。` +
              '本轮会退回 CPU（int8）跑，速度较慢。修 GPU：' +
              'pip install nvidia-cublas-cu12 nvidia-cudnn-cu12，' +
              '再把 site-packages 下 nvidia/*/bin 全部加进 PATH 后重跑本脚本。'
          });
        }
      }
      const models = report.models || {};
      checks.models = models;
      if (!models.available) {
        warnings.push({
          code: 'MODEL_NOT_CACHED',
          message:
            `模型 ${configuredModel} 不在本地缓存（已缓存：${(models.cached || []).join(', ') || '无'}）。` +
            '首次转写会联网下载权重。'
        });
      }
      recommendation = recommendModel(report.resources || {}, cuda, (config.whisper || {}).model_options || {});
    }
  }

  const modelConfirmationRequired = !modelConfirmed;
  if (modelConfirmationRequired) {
    warnings.push({
      code: 'MODEL_CONFIRMATION_REQUIRED',
      message:
        `首次使用需要确认转写模型。当前配置 ${configuredModel}，按实测资源（${recommendation.cpu || '?'} 核 / ` +
        `${recommendation.ram_gb || '?'}GB）建议 ${recommendation.recommended}。` +
        '确认后用 --model <名字> 写回配置，之后不再问。'
    });
  }

  if (onboardingStatus.onboarding_required) {
    const keys = onboardingStatus.missing_items.map((item) => item.key).join(', ');
    warnings.push({
      code: 'ONBOARDING_REQUIRED',
      message: `首次初始化尚未完成，请与使用者对齐以下配置后执行 --complete-onboarding：${keys}`
    });
  }

  const stamp = {
    checked_at: new Date().toISOString(),
    ok: errors.length === 0,
    device: checks.device || 'cpu',
    compute_type: checks.compute_type || 'int8',
    model: configuredModel,
    model_confirmed: modelConfirmed || Boolean(chooseModel || onboardingUpdates?.model),
    model_confirmed_at: modelConfirmed
      ? existing?.model_confirmed_at
      : ((chooseModel || onboardingUpdates?.model) ? new Date().toISOString() : null),
    onboarding_completed: onboardingStatus.completed,
    resources: checks.resources || {},
    model_recommendation: recommendation,
    versions: {
      node: checks.node?.version,
      ffmpeg: checks.ffmpeg?.version,
      ffprobe: checks.ffprobe?.version,
      tesseract: checks.tesseract?.version,
      yt_dlp: checks.yt_dlp?.ok ? 'present' : 'missing',
      python: checks.python?.version,
      faster_whisper: checks.python_probe?.faster_whisper?.version,
      ctranslate2: checks.python_probe?.ctranslate2?.version
    },
    models: checks.models || {},
    errors,
    warnings
  };

  await mkdir(stateDir, { recursive: true });
  await writeFile(stampPath, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8');

  return {
    skipped: false,
    state_dir: stateDir,
    stamp_path: stampPath,
    stamp,
    checks,
    model: configuredModel,
    model_confirmation_required: modelConfirmationRequired,
    onboarding_required: onboardingStatus.onboarding_required,
    onboarding_status: onboardingStatus,
    model_recommendation: recommendation,
    errors,
    warnings
  };
}

function renderSummary(result) {
  const lines = [];
  lines.push(`[SELFCHECK] ${result.skipped ? 'SKIP' : result.errors.length ? 'FAIL' : 'OK'}`);
  if (result.skipped) {
    lines.push(`  ${result.reason}`);
    lines.push(`  转写模型：${result.model}`);
    lines.push(`  状态戳：${result.stamp_path}`);
    return lines.join('\n');
  }
  const c = result.checks || {};
  const r = c.resources || {};
  lines.push(`  机器：${r.cpu_count || '?'} 核 / ${r.ram_gb || '?'}GB 内存  (${r.platform || '?'})`);
  lines.push(`  node=${c.node?.version || 'n/a'} ffmpeg=${c.ffmpeg?.ok ? 'ok' : 'MISSING'} ` +
    `ffprobe=${c.ffprobe?.ok ? 'ok' : 'MISSING'} tesseract=${c.tesseract?.ok ? 'ok' : 'MISSING'}`);
  lines.push(`  python=${c.python?.version || 'MISSING'} faster-whisper=${c.python_probe?.faster_whisper?.version || 'MISSING'}`);
  lines.push(`  转写后端：device=${result.stamp.device} compute_type=${result.stamp.compute_type}  模型=${result.model}`);
  const rec = result.model_recommendation || {};
  if (rec.options && rec.options.length) {
    lines.push(`  模型选项（建议 ${rec.recommended}：${rec.reason}）：`);
    for (const option of rec.options) {
      lines.push(`    ${option.recommended ? '*' : ' '} ${option.id.padEnd(10)} 适合 ${option.fit}${option.note ? '  —— ' + option.note : ''}`);
    }
  }
  if (result.model_confirmation_required || result.onboarding_required) {
    lines.push('  *** 需要使用者完成首次初始化对齐（退出码 2），对齐后带 --complete-onboarding 写回配置 ***');
    for (const item of result.onboarding_status?.missing_items || []) {
      lines.push(`    - ${item.key}: ${item.label}${item.default_value ? `（默认：${item.default_value}）` : ''}`);
    }
  }
  for (const warning of result.warnings) lines.push(`  WARN  ${warning.code}: ${warning.message}`);
  for (const error of result.errors) lines.push(`  ERROR ${error.code}: ${error.message}`);
  lines.push(`  状态戳：${result.stamp_path}`);
  return lines.join('\n');
}

async function main() {
  const args = parseArgs();
  const skillRoot = skillRootFrom(import.meta.url);
  const config = await loadConfig(skillRoot);

  const chooseModel = args.model && args.model !== true ? String(args.model) : null;
  if (chooseModel) {
    const known = Object.keys((config.whisper || {}).model_options || {}).filter((k) => !k.startsWith('_'));
    if (known.length && !known.includes(chooseModel)) {
      throw new Error(
        `[UNKNOWN_MODEL] 不认识的模型「${chooseModel}」。\n` +
        `可选：${known.join(' / ')}`
      );
    }
  }

  const onboardingUpdates = {};
  if (args.profile && args.profile !== true) {
    const knownProfiles = Object.keys(config.profiles || {}).filter((k) => !k.startsWith('_'));
    if (knownProfiles.length && !knownProfiles.includes(String(args.profile))) {
      throw new Error(`[UNKNOWN_PROFILE] 不认识的 profile「${args.profile}」。可选：${knownProfiles.join(' / ')}`);
    }
    onboardingUpdates.profile = String(args.profile);
  }
  if (args['work-root'] && args['work-root'] !== true) onboardingUpdates.workRoot = String(args['work-root']);
  if (args['library-root'] && args['library-root'] !== true) onboardingUpdates.libraryRoot = String(args['library-root']);
  if (args['cookies-file'] !== undefined && args['cookies-file'] !== true) {
    onboardingUpdates.cookiesFile = String(args['cookies-file']);
  }
  if (args.targets && args.targets !== true) onboardingUpdates.targets = String(args.targets);
  if (args['feishu-adapter'] && args['feishu-adapter'] !== true) {
    onboardingUpdates.feishuAdapter = String(args['feishu-adapter']);
  }
  if (args['feishu-folder'] !== undefined && args['feishu-folder'] !== true) {
    onboardingUpdates.feishuFolder = String(args['feishu-folder']);
  }
  if (args['complete-onboarding']) onboardingUpdates.completeOnboarding = true;

  // 首次初始化必须「一次性对齐」：--complete-onboarding 时六个问题都要有明确回答（cookies 可以传 none）。
  if (onboardingUpdates.completeOnboarding) {
    const missingFlags = [];
    if (!chooseModel) missingFlags.push('--model');
    if (!onboardingUpdates.profile) missingFlags.push('--profile');
    if (!onboardingUpdates.workRoot) missingFlags.push('--work-root');
    if (!onboardingUpdates.libraryRoot) missingFlags.push('--library-root');
    if (onboardingUpdates.cookiesFile === undefined) missingFlags.push('--cookies-file');
    if (!onboardingUpdates.targets) missingFlags.push('--targets');
    if (missingFlags.length) {
      throw new Error(`[ONBOARDING_INCOMPLETE] 首次初始化需要一次性对齐 6 项，缺少：${missingFlags.join(' / ')}`);
    }
    const allowedTargets = config.delivery?.supported_targets || [];
    const targetList = String(onboardingUpdates.targets).split(',').map((s) => s.trim()).filter(Boolean);
    const unknownTargets = targetList.filter((t) => allowedTargets.length && !allowedTargets.includes(t));
    if (unknownTargets.length) {
      throw new Error(`[UNKNOWN_DELIVERY_TARGET] 不支持的交付出口：${unknownTargets.join(', ')}；可选：${allowedTargets.join(', ')}`);
    }
  }

  const result = await runSelfCheck({
    skillRoot,
    config,
    force: Boolean(args.force),
    chooseModel,
    onboardingUpdates: Object.keys(onboardingUpdates).length ? onboardingUpdates : null
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderSummary(result)}\n`);
  }
  process.exitCode = resolveExitCode({
    errorCount: result.errors.length,
    modelConfirmationRequired: Boolean(result.model_confirmation_required),
    onboardingRequired: Boolean(result.onboarding_required)
  });
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
