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
  supportsSubagent = true,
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

  if (profileRoute?.asr?.runLocalWhisper !== false) {
    commands.push(
      wrap(
        'asr_transcribe',
        `node "${path.join(skillRoot, 'scripts', 'asr_transcribe.mjs')}" --audio "${segment.audio_file || path.join(cutDir, `${partId}.wav`)}" --offset ${segment.start} --out "${path.join(cutDir, `${partId}.asr.json`)}"${profileRoute?.asr?.preferMlx ? ' --prefer-mlx' : ''}`
      )
    );
  } else if (profileRoute?.asr?.strategy === 'external_hook' && profileRoute.asr.externalHook) {
    const hookCmd = String(profileRoute.asr.externalHook)
      .replaceAll('{audio}', segment.audio_file || path.join(cutDir, `${partId}.wav`))
      .replaceAll('{out}', path.join(cutDir, `${partId}.asr.json`))
      .replaceAll('{offset}', String(segment.start));
    commands.push(wrap('external_asr_hook', hookCmd));
  }

  if (subtitleTrack && profileRoute?.asr?.strategy !== 'degraded_no_asr') {
    commands.push(
      wrap(
        'align_transcripts',
        `node "${path.join(skillRoot, 'scripts', 'align_transcripts.mjs')}" --asr "${path.join(cutDir, `${partId}.asr.json`)}" --subtitle-track "${subtitleTrack}" --part "${partId}" --out "${path.join(cutDir, `${partId}.align.json`)}"`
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
      align_json: subtitleTrack ? path.join(cutDir, `${partId}.align.json`) : null,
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
  supportsSubagent = true,
  workDir,
  skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  sourceMedia = '',
  mediaInfo = '',
  subtitleTrack = null,
  profileName = null,
  config = null
} = {}) {
  const cfg = config || (await loadConfig());
  const resolvedMode = resolveExecutionMode({
    mode,
    segmentCount: segments.length,
    supportsSubagent,
    config: cfg
  });
  const profileRoute = await buildProfileRoute({
    profileName,
    hasSubtitleTrack: Boolean(subtitleTrack),
    config: cfg
  });

  if (resolvedMode === 'subagent') {
    const batchSize = Math.max(1, Number(cfg.execution?.max_parallel_subagents ?? 4));
    const dispatchItems = segments.map((seg) => ({
      part_id: seg.part_id,
      segment_start: seg.start,
      segment_end: seg.end,
      audio_file: seg.audio_file || path.join(workDir, 'artifacts', 'cut', `${seg.part_id}.wav`),
      subtitle_track: subtitleTrack || null,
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
  const supportsSubagent = args['supports-subagent'] !== 'false';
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
