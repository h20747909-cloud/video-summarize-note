#!/usr/bin/env node
/**
 * asr_transcribe.mjs — 本地 faster-whisper 转写封装（不调用任何云端 API）。
 *
 * 职责：
 *   1. 解析 python 解释器与 faster-whisper 参数（默认取 references/pipeline-config.json 的 whisper 段）
 *   2. 串行化：GPU 显存有限，多个子 agent 同时加载模型会 OOM —— 用文件锁把 ASR 排队
 *   3. 调用 scripts/whisper_local.py，产出 part-NN.asr.json
 *
 * 密钥、端点、重试全部取消：本 skill 不再访问外部 API。
 *
 * 错误码：
 *   [WHISPER_PYTHON_MISSING] 找不到 python 解释器
 *   [WHISPER_MODULE_MISSING] python 里没有 faster-whisper
 *   [WHISPER_FAILED] 转写失败（脚本自身已打印更细的原因）
 *   [WHISPER_LOCK_TIMEOUT] 排队等锁超时
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import {
  parseArgs, requireArg, run, loadConfig, skillRootFrom, sameFile, resolveStateDir, readSelfCheckStamp
} from './lib.mjs';
import { acquireLock, withCpuLock } from './resource_lock.mjs';

export { acquireLock };

export const DEFAULT_WHISPER_CONFIG = {
  engine: 'faster-whisper',
  python: 'python',
  model: 'small',
  device: 'auto',
  compute_type: 'float16',
  cpu_compute_type: 'int8',
  beam_size: 5,
  vad_filter: true,
  language: null,
  max_concurrent: 1,
  model_cache_dir: null,
  lock_timeout_seconds: 3600,
  confidence: {
    avg_logprob_threshold: -1.0,
    no_speech_prob_threshold: 0.6,
    compression_ratio_threshold: 2.4
  },
  retry: {
    temperature: 0.4,
    beam_size: 8,
    max_ratio: 0.5
  }
};

const PYTHON_CANDIDATES = ['python', 'python3', 'py'];

async function resolvePython(preferred) {
  const candidates = preferred && preferred !== 'python' ? [preferred, ...PYTHON_CANDIDATES] : PYTHON_CANDIDATES;
  for (const candidate of candidates) {
    const res = await run(candidate, ['--version']);
    if (res.ok) return candidate;
  }
  throw new Error(
    '[WHISPER_PYTHON_MISSING] 找不到可用的 python 解释器（试过 ' + candidates.join(' / ') + '）。\n' +
    '下一步：安装 Python 3.9+ 并确保 python 在 PATH 里，或在 references/pipeline-config.json 的 whisper.python 里指定绝对路径。'
  );
}

/**
 * 文件锁：把 ASR 串行化。
 * 实现挪到了 resource_lock.mjs —— 转写、抽帧、OCR 三件重活共用同一把锁，
 * 目标环境是 1 核 / 3GB，并行跑会撑爆内存。
 * 这里保留 re-export 方便既有引用。
 */

export async function transcribe({
  audioPath, outPath, offset = 0, language, model, device, computeType, beamSize,
  initialPrompt, modelDir, temperature, clipStart, clipEnd, config = {}
}) {
  const cfg = { ...DEFAULT_WHISPER_CONFIG, ...config };
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'whisper_local.py');
  const python = await resolvePython(cfg.python);

  const pyArgs = [
    script,
    '--audio', audioPath,
    '--out', outPath,
    '--offset', String(offset),
    '--model', String(model || cfg.model),
    '--device', String(device || cfg.device),
    '--compute-type', String(computeType || cfg.compute_type),
    '--cpu-compute-type', String(cfg.cpu_compute_type),
    '--beam-size', String(beamSize || cfg.beam_size)
  ];
  if (language) pyArgs.push('--language', String(language));
  if (cfg.vad_filter === false) pyArgs.push('--no-vad');
  if (opts.preferMlx || process.env.V2N_PROFILE === 'mac-silicon') pyArgs.push('--prefer-mlx');
  if (initialPrompt) pyArgs.push('--initial-prompt', String(initialPrompt));
  if (modelDir) pyArgs.push('--model-dir', String(modelDir));
  // 二次重转用：温度回退 + 只转写音频内的指定区间
  if (temperature !== undefined && temperature !== null && Number.isFinite(Number(temperature))) {
    pyArgs.push('--temperature', String(temperature));
  }
  if (clipStart !== undefined && clipStart !== null && Number.isFinite(Number(clipStart))) {
    pyArgs.push('--clip-start', String(clipStart));
  }
  if (clipEnd !== undefined && clipEnd !== null && Number.isFinite(Number(clipEnd))) {
    pyArgs.push('--clip-end', String(clipEnd));
  }

  const res = await run(python, pyArgs);
  if (!res.ok) {
    const stderr = String(res.stderr || '');
    if (stderr.includes('WHISPER_MODULE_MISSING')) {
      throw new Error(
        `[WHISPER_MODULE_MISSING] python 里没有 faster-whisper。\n${stderr.trim()}\n` +
        '下一步：pip install faster-whisper'
      );
    }
    throw new Error(
      `[WHISPER_FAILED] 本地转写失败。\n${stderr.trim() || String(res.stdout || '').trim()}\n` +
      '下一步：按上面 WHISPER_XXX 的提示处理后重试。'
    );
  }
  return res;
}

/**
 * slim / metrics 旁挂文件的路径。
 * out 不以 `.asr.json` 结尾时按 `<base>.slim.json` 推导 —— 绝不能把旁挂内容写回 out 本身：
 * asr_retry 用的临时输出是 `<...>.retry-N.json`，旧的 replace 推导在那里会原样返回 out，
 * 于是 slim 与 metrics 依次覆盖掉重转结果，调用方读到的只剩指标、没有 text。
 */
export function sidecarPaths(out) {
  if (/\.asr\.json$/.test(out)) {
    return {
      slim: out.replace(/\.asr\.json$/, '.asr.slim.json'),
      txt: out.replace(/\.asr\.json$/, '.asr.txt'),
      metrics: out.replace(/\.asr\.json$/, '.asr.metrics.json')
    };
  }
  const base = out.replace(/\.json$/, '');
  return { slim: `${base}.slim.json`, txt: `${base}.txt`, metrics: `${base}.metrics.json` };
}

/** 紧凑纯文本视图：每行 `index|start-end|text`，相比 JSON 再省约 40-50% 结构 token。 */
export function buildCompactText(payload) {
  const lines = [`# lang=${payload.language ?? 'n/a'} offset=${payload.offset ?? 0} duration=${payload.duration ?? 0}`];
  for (const seg of payload.segments || []) {
    const clean = String(seg.text || '').replace(/\r?\n+/g, ' ').trim();
    lines.push(`${seg.index}|${seg.start}-${seg.end}|${clean}`);
  }
  return `${lines.join('\n')}\n`;
}

/** 模型视图：每段只留 index / start / end / text。 */
export function buildSlim(payload) {
  return {
    source: 'asr',
    engine: payload.engine,
    offset: payload.offset,
    duration: payload.duration,
    language: payload.language,
    segments: (payload.segments || []).map((seg) => ({
      index: seg.index,
      start: seg.start,
      end: seg.end,
      text: seg.text
    }))
  };
}

/** 置信度指标旁挂：只给 flag_low_confidence.mjs 读。 */
export function buildMetrics(payload, out) {
  return {
    part: path.basename(out),
    segments: (payload.segments || []).map((seg) => ({
      index: seg.index,
      start: seg.start,
      end: seg.end,
      avg_logprob: seg.avg_logprob ?? null,
      no_speech_prob: seg.no_speech_prob ?? null,
      compression_ratio: seg.compression_ratio ?? null,
      temperature: seg.temperature ?? null
    }))
  };
}

async function main() {
  const args = parseArgs();
  const audioPath = path.resolve(requireArg(args, 'audio'));
  const out = path.resolve(requireArg(args, 'out'));
  const offset = Number(args.offset || 0);
  const language = args.language && args.language !== true ? String(args.language) : undefined;

  const config = await loadConfig(skillRootFrom(import.meta.url));
  const cfg = { ...DEFAULT_WHISPER_CONFIG, ...(config.whisper || {}) };

  // 自检戳里存着这台机器真实可用的后端；用它决定 device，避免每次都去撞一次 CUDA 失败
  const stateDir = await resolveStateDir(skillRootFrom(import.meta.url), config.self_check?.state_dir);
  const stamp = await readSelfCheckStamp(stateDir);
  const explicitDevice = args.device && args.device !== true ? String(args.device) : null;
  const explicitCompute = args['compute-type'] && args['compute-type'] !== true ? String(args['compute-type']) : null;
  const device = explicitDevice || (stamp && stamp.device ? stamp.device : null);
  const computeType = explicitCompute
    || (device === 'cpu' ? 'int8' : null)
    || (stamp && stamp.device === 'cpu' ? 'int8' : null);

  await mkdir(path.dirname(out), { recursive: true });

  // 转写与抽帧、OCR 共用一把 CPU 锁：目标机器只有 1 核 3GB，并行会撑爆内存
  await withCpuLock(async () => {
    const tmpOut = `${out}.tmp`;
    await transcribe({
      audioPath,
      outPath: tmpOut,
      offset,
      language: language ?? (cfg.language || undefined),
      model: args.model && args.model !== true ? String(args.model) : undefined,
      device,
      computeType,
      beamSize: args['beam-size'] && args['beam-size'] !== true ? Number(args['beam-size']) : undefined,
      initialPrompt: args['initial-prompt'] && args['initial-prompt'] !== true ? String(args['initial-prompt']) : undefined,
      modelDir: args['model-dir'] && args['model-dir'] !== true ? String(args['model-dir']) : undefined,
      temperature: args.temperature !== undefined && args.temperature !== true ? Number(args.temperature) : undefined,
      clipStart: args['clip-start'] !== undefined && args['clip-start'] !== true ? Number(args['clip-start']) : undefined,
      clipEnd: args['clip-end'] !== undefined && args['clip-end'] !== true ? Number(args['clip-end']) : undefined,
      config: cfg
    });
    const produced = await readFile(tmpOut, 'utf8');
    await writeFile(out, produced, 'utf8');
    await unlink(tmpOut).catch(() => {});
    const payload = JSON.parse(produced);

    // 模型视图：只留 { index, start, end, text }。
    // 置信度字段（avg_logprob / no_speech_prob / compression_ratio / temperature）对模型没用，
    // 却是纯噪声 —— 每个分段多 6 个字段，一段 400 个分段就是上万 token。
    // 指标单独落到旁挂文件，只给 flag_low_confidence.mjs 读。
    const side = sidecarPaths(out);
    await writeFile(side.slim, `${JSON.stringify(buildSlim(payload), null, 2)}\n`, 'utf8');
    await writeFile(side.txt, buildCompactText(payload), 'utf8');
    await writeFile(side.metrics, `${JSON.stringify(buildMetrics(payload, out), null, 2)}\n`, 'utf8');

    const words = (payload.segments || []).reduce((sum, s) => sum + String(s.text || '').length, 0);
    process.stdout.write(
      `[ASR] segments=${(payload.segments || []).length} chars=${words} ` +
      `device=${payload.device} compute_type=${payload.compute_type} lang=${payload.language ?? 'n/a'} -> ${out}\n`
    );
  });
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
