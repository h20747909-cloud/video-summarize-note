#!/usr/bin/env node
/**
 * self_check.mjs — 首次使用本 skill 时的环境体检。
 *
 * 检查项：
 *   node / ffmpeg / ffprobe / tesseract(+语言包) / yt-dlp / python / faster-whisper / ctranslate2
 *   GPU：做一次**真实推理**（加载 smallest 模型 + 转写 1 秒合成音频），
 *        不靠 ctranslate2.get_cuda_device_count() 这种只看驱动的假阳性判定。
 *
 * 首次运行（状态戳不存在或过期）才需要跑；之后每次都会读到戳并跳过。
 * 状态戳位置：references/pipeline-config.json 的 self_check.state_dir →
 * <skill_root>/state → ~/.cache/video-to-notes-layered（按可写性依次回退）。
 *
 * 用法：
 *   node scripts/self_check.mjs            # 首次使用 / 过期时自动跑
 *   node scripts/self_check.mjs --force    # 强制重跑
 *   node scripts/self_check.mjs --json     # 只输出 JSON
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { parseArgs, run, loadConfig, skillRootFrom, sameFile, resolveStateDir } from './lib.mjs';
import { findTool } from './find_tool.mjs';

const MIN_NODE_MAJOR = 20;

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
  const configPath = path.join(skillRoot, 'references', 'pipeline-config.json');
  const raw = await readFile(configPath, 'utf8');
  const config = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  config.whisper = { ...(config.whisper || {}), model };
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

export async function runSelfCheck({ skillRoot, config = {}, force = false, chooseModel = null }) {
  const selfCfg = config.self_check || {};
  const maxAgeDays = Number(selfCfg.max_age_days ?? 30);
  const stateDir = await resolveStateDir(skillRoot, selfCfg.state_dir);
  const stampPath = path.join(stateDir, 'selfcheck.json');

  // 用者确认过模型吗？确认过就写进配置，没确认过就要问。
  if (chooseModel) {
    await writeModelToConfig(skillRoot, chooseModel);
    config = { ...config, whisper: { ...(config.whisper || {}), model: chooseModel } };
    force = true;
  }
  const configuredModel = (config.whisper || {}).model || 'small';

  const existing = await readStamp(stateDir);
  // 这次调用本身就带模型 → 视为使用者已经拍板
  const modelConfirmed = Boolean(chooseModel)
    || Boolean(existing && existing.model_confirmed && existing.model === configuredModel);
  if (!force && !chooseModel && stampFresh(existing, maxAgeDays) && modelConfirmed) {
    return {
      skipped: true,
      reason: `环境自检 ${existing.checked_at} 已通过（${maxAgeDays} 天内免复检）`,
      state_dir: stateDir,
      stamp_path: stampPath,
      stamp: existing,
      model: configuredModel,
      model_confirmation_required: false,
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
      // 模型建议：按实测资源给，最终由使用者确认
      recommendation = recommendModel(report.resources || {}, cuda, (config.whisper || {}).model_options || {});
    }
  }

  // 模型确认：第一次用必须问使用者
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

  const stamp = {
    checked_at: new Date().toISOString(),
    ok: errors.length === 0,
    device: checks.device || 'cpu',
    compute_type: checks.compute_type || 'int8',
    model: configuredModel,
    model_confirmed: modelConfirmed || Boolean(chooseModel),
    model_confirmed_at: modelConfirmed
      ? existing?.model_confirmed_at
      : (chooseModel ? new Date().toISOString() : null),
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
  if (result.model_confirmation_required) {
    lines.push('  *** 需要使用者确认转写模型（退出码 2）：node scripts/self_check.mjs --model <名字> ***');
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

  const result = await runSelfCheck({
    skillRoot,
    config,
    force: Boolean(args.force),
    chooseModel
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderSummary(result)}\n`);
  }
  if (result.errors.length) process.exitCode = 1;
  // 需要确认模型时用退出码 2 标记（不是失败，是「等使用者拍板」）
  if (result.model_confirmation_required) process.exitCode = 2;
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
