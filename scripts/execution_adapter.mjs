import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  parseArgs,
  readJson,
  requireArg,
  sameFile,
  writeJson
} from './lib.mjs';
import { buildProfileRoute, wrapSshCommand } from './profile_router.mjs';

export function resolveExecutionMode({
  mode = null,
  segmentCount = 1,
  supportsSubagent = false,
  profileName = null,
  config = null
} = {}) {
  const execCfg = config?.execution || {};
  const supported = execCfg.supported_modes || ['subagent', 'serial-batch', 'single-pass'];
  const requested = String(mode || execCfg.mode || 'auto').trim();

  if (requested !== 'auto') {
    if (!supported.includes(requested)) {
      throw new Error(
        `[UNKNOWN_EXECUTION_MODE] 不支持的执行模式 "${requested}"，可选: ${supported.join(', ')}`
      );
    }
    return requested;
  }

  const singlePassMax = Number(execCfg.single_pass_max_segments ?? 1);
  if (segmentCount <= singlePassMax) {
    return 'single-pass';
  }

  // 算力预设里的特殊分支只有「命令规划路径（serial-batch / single-pass）」才能执行：
  // - local-lite 的 subtitle_only / external_hook 由 buildSegmentCommands 生成对应命令；
  // - remote_ssh 的 ssh 包装同理。
  // 这些情况 auto 不改路由到 subagent，避免预设被静默忽略。
  const activeProfile = String(profileName || config?.active_profile || 'local-full');
  const profileCfg = (config?.profiles || {})[activeProfile] || {};
  const remoteSshEnabled = Boolean(profileCfg.remote_ssh?.enabled);
  if (activeProfile === 'local-lite' || remoteSshEnabled) {
    return 'serial-batch';
  }
  return supportsSubagent ? 'subagent' : 'serial-batch';
}

function buildSegmentCommands({
  segment,
  workDir,
  skillRoot,
  sourceMedia,
  subtitleTrack,
  profileRoute
}) {
  const partId = segment.part_id;
  const cutDir = path.join(workDir, 'artifacts', 'cut');
  const framesDir = path.join(cutDir, partId, 'frames');
  const remoteSsh = profileRoute?.profile?.remote_ssh || null;
  const commands = [];

  const wrap = (stepName, cmd) => {
    const wrapped = wrapSshCommand({ remoteSsh, command: cmd });
    return {
      step: stepName,
      transport: wrapped.transport,
      command: wrapped.command
    };
  };

  const audioFile = segment.audio_file || path.join(cutDir, `${partId}.wav`);
  const asrJsonPath = path.join(cutDir, `${partId}.asr.json`);
  const lowconfJsonPath = path.join(cutDir, `${partId}.lowconf.json`);
  const glossaryPath = path.join(skillRoot, 'references', 'glossary.md');

  if (profileRoute?.asr?.runLocalWhisper !== false) {
    commands.push(
      wrap(
        'asr_transcribe',
        `node "${path.join(skillRoot, 'scripts', 'asr_transcribe.mjs')}" --audio "${audioFile}" --offset ${segment.start} --out "${asrJsonPath}"${profileRoute?.asr?.preferMlx ? ' --prefer-mlx' : ''}`
      )
    );
    // 无字幕轨时的「置信度第二路」：标低置信 → 二次重转（没有 flagged 时 asr_retry 是 no-op）。
    // 与 subagent 路径的 transcribe.md 保持同一套步骤，不让 serial-batch 少一路纠错。
    commands.push(
      wrap(
        'flag_low_confidence',
        `node "${path.join(skillRoot, 'scripts', 'flag_low_confidence.mjs')}" --asr "${asrJsonPath}" --out "${lowconfJsonPath}"`
      )
    );
    commands.push(
      wrap(
        'asr_retry',
        `node "${path.join(skillRoot, 'scripts', 'asr_retry.mjs')}" --audio "${audioFile}" --offset ${segment.start} --asr "${asrJsonPath}" --lowconf "${lowconfJsonPath}" --glossary "${glossaryPath}" --out "${asrJsonPath}"`
      )
    );
  } else if (profileRoute?.asr?.strategy === 'external_hook' && profileRoute.asr.externalHook) {
    const hookCmd = String(profileRoute.asr.externalHook)
      .replaceAll('{audio}', audioFile)
      .replaceAll('{out}', asrJsonPath)
      .replaceAll('{offset}', String(segment.start));
    commands.push(wrap('external_asr_hook', hookCmd));
  } else if (profileRoute?.asr?.strategy === 'subtitle_only' && subtitleTrack) {
    // local-lite 有字幕轨：直接把字幕切片转成下游可读的 part-NN.asr.json（不再要求一份不存在的 ASR 结果）
    commands.push(
      wrap(
        'subtitle_to_asr',
        `node "${path.join(skillRoot, 'scripts', 'subtitle_to_asr.mjs')}" --track "${subtitleTrack}" --part "${partId}" --offset ${segment.start} --out "${asrJsonPath}"`
      )
    );
  }

  // 双路比对只在「ASR 与字幕是两条独立来源」时才有意义；subtitle_only 时二者同源，直接跳过。
  const alignProduced =
    Boolean(subtitleTrack) && !['degraded_no_asr', 'subtitle_only'].includes(profileRoute?.asr?.strategy);
  if (alignProduced) {
    commands.push(
      wrap(
        'align_transcripts',
        `node "${path.join(skillRoot, 'scripts', 'align_transcripts.mjs')}" --asr "${asrJsonPath}" --subtitle-track "${subtitleTrack}" --part "${partId}" --out "${path.join(cutDir, `${partId}.align.json`)}"`
      )
    );
  }

  if (profileRoute?.frames?.extract !== false) {
    commands.push(
      wrap(
        'extract_frames',
        `node "${path.join(skillRoot, 'scripts', 'extract_frames.mjs')}" --input "${sourceMedia}" --start ${segment.start} --end ${segment.end} --outdir "${framesDir}"`
      )
    );
    if (profileRoute?.frames?.ocr !== false) {
      commands.push(
        wrap(
          'ocr_frames',
          `node "${path.join(skillRoot, 'scripts', 'ocr_frames.mjs')}" --index "${path.join(framesDir, 'frames.json')}" --out "${path.join(framesDir, 'frames.json')}"`
        )
      );
    }
    const dur = Math.max(1, Math.round(Number(segment.end) - Number(segment.start)));
    commands.push(
      wrap(
        'selection_budget',
        `node "${path.join(skillRoot, 'scripts', 'selection_budget.mjs')}" --duration ${dur} --segments 1`
      )
    );
  }

  return {
    part_id: partId,
    start: segment.start,
    end: segment.end,
    commands,
    outputs: {
      asr_slim_json: path.join(cutDir, `${partId}.asr.slim.json`),
      align_json: alignProduced ? path.join(cutDir, `${partId}.align.json`) : null,
      frames_json: profileRoute?.frames?.extract !== false ? path.join(framesDir, 'frames.json') : null,
      transcript_json: path.join(cutDir, `${partId}.transcript.json`),
      summary_json: path.join(cutDir, `${partId}.summary.json`),
      images_json: path.join(cutDir, `${partId}.images.json`)
    }
  };
}

export async function buildExecutionPlan({
  segments = [],
  mode = null,
  supportsSubagent = false,
  workDir,
  skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  sourceMedia = '',
  mediaInfo = '',
  subtitleTrack = null,
  profileName = null,
  config = null
} = {}) {
  const cfg = config || (await loadConfig(skillRoot));
  const profileRoute = await buildProfileRoute({
    profileName,
    hasSubtitleTrack: Boolean(subtitleTrack),
    config: cfg
  });

  if (profileRoute.asr.strategy === 'degraded_no_asr') {
    throw new Error(
      `[LOCAL_LITE_NO_ASR_SOURCE] 算力预设 local-lite 没有字幕轨可用，且 profiles.local-lite.external_asr_hook 未配置。` +
      '下一步：改用 --profile local-full，或配置 external_asr_hook，或提供带字幕轨的输入。'
    );
  }

  const resolvedMode = resolveExecutionMode({
    mode,
    segmentCount: segments.length,
    supportsSubagent,
    profileName: profileRoute.profile.name,
    config: cfg
  });

  if (resolvedMode === 'subagent' && (profileRoute.profile.name === 'local-lite' || profileRoute.runtime.transport === 'ssh')) {
    throw new Error(
      `[PROFILE_REQUIRES_SERIAL] 算力预设 ${profileRoute.profile.name} 需要使用命令规划路径（serial-batch / single-pass），` +
      '不能用 subagent 模式；请去掉显式 --mode subagent 或改用 serial-batch。'
    );
  }

  if (resolvedMode === 'subagent') {
    const batchSize = Math.max(1, Number(cfg.execution?.max_parallel_subagents ?? 4));
    const dispatchItems = segments.map((seg) => ({
      part_id: seg.part_id,
      segment_start: seg.start,
      segment_end: seg.end,
      audio_file: seg.audio_file || path.join(workDir, 'artifacts', 'cut', `${seg.part_id}.wav`),
      subtitle_track: subtitleTrack || null,
      profile: profileRoute.profile.name,
      asr_strategy: profileRoute.asr.strategy,
      extract_frames: profileRoute.frames.extract,
      ocr_frames: profileRoute.frames.ocr,
      worker_manual: path.join(skillRoot, 'sub-skills', 'segment-worker', 'SKILL.md'),
      template_file: path.join(skillRoot, 'references', 'dispatch-template.md')
    }));
    const batches = [];
    for (let i = 0; i < dispatchItems.length; i += batchSize) {
      batches.push(dispatchItems.slice(i, i + batchSize));
    }
    return {
      mode: 'subagent',
      profile: profileRoute.profile.name,
      asr_strategy: profileRoute.asr.strategy,
      segment_count: segments.length,
      max_parallel: batchSize,
      batches
    };
  }

  const tasks = segments.map((seg) =>
    buildSegmentCommands({
      segment: seg,
      workDir,
      skillRoot,
      sourceMedia,
      subtitleTrack,
      profileRoute
    })
  );

  return {
    mode: resolvedMode,
    profile: profileRoute.profile.name,
    asr_strategy: profileRoute.asr.strategy,
    segment_count: segments.length,
    tasks
  };
}

async function main() {
  const args = parseArgs();
  const planFile = requireArg(args, 'plan');
  const workDir = path.resolve(requireArg(args, 'work-dir'));
  const plan = await readJson(path.resolve(planFile));
  const segments = Array.isArray(plan.segments) ? plan.segments : [];
  // 不传时默认 false：无法确认宿主支持子代理时，不假设它支持。
  const supportsSubagent = args['supports-subagent'] === 'true' || args['supports-subagent'] === true;
  const result = await buildExecutionPlan({
    segments,
    mode: args.mode && args.mode !== true ? String(args.mode) : null,
    supportsSubagent,
    workDir,
    sourceMedia: args['source-media'] && args['source-media'] !== true ? String(args['source-media']) : (plan.source_media || ''),
    mediaInfo: args['media-info'] && args['media-info'] !== true ? String(args['media-info']) : '',
    subtitleTrack: args['subtitle-track'] && args['subtitle-track'] !== true ? String(args['subtitle-track']) : null,
    profileName: args.profile && args.profile !== true ? String(args.profile) : null
  });
  if (args.out && args.out !== true) {
    await writeJson(path.resolve(String(args.out)), result);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
