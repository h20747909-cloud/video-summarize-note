import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  parseArgs,
  sameFile,
  skillRootFrom,
  writeJson
} from './lib.mjs';

/** POSIX 单引号 shell 转义：避免 JSON.stringify 的双引号让 $ / 反引号被远端 shell 展开。 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function resolveProfile({ profileName = null, config = null, env = process.env } = {}) {
  const cfg = config || {};
  const profiles = cfg.profiles || {};
  const selectedName = String(
    profileName || env?.V2N_PROFILE || cfg.active_profile || 'local-full'
  ).trim();

  const raw = profiles[selectedName];
  if (!raw || typeof raw !== 'object') {
    const available = Object.keys(profiles).filter((k) => !k.startsWith('_'));
    throw new Error(
      `[UNKNOWN_PROFILE] 未找到算力预设 "${selectedName}"，可选: ${available.join(', ') || '无'}`
    );
  }

  return {
    name: selectedName,
    description: raw.description || '',
    asr_strategy: raw.asr_strategy || 'local_whisper',
    external_asr_hook: raw.external_asr_hook || null,
    extract_frames: raw.extract_frames !== false,
    ocr_frames: raw.ocr_frames !== false,
    cpu_lock: raw.cpu_lock !== undefined ? Boolean(raw.cpu_lock) : Boolean(cfg.runtime?.cpu_lock ?? true),
    remote_ssh: raw.remote_ssh ? { ...raw.remote_ssh } : null
  };
}

export function wrapSshCommand({ remoteSsh, command }) {
  if (!remoteSsh || !remoteSsh.enabled || !remoteSsh.host) {
    return { transport: 'local', command };
  }
  const target = remoteSsh.user ? `${remoteSsh.user}@${remoteSsh.host}` : remoteSsh.host;
  const parts = ['ssh'];
  if (remoteSsh.port && Number(remoteSsh.port) !== 22) {
    parts.push('-p', String(Number(remoteSsh.port)));
  }
  if (remoteSsh.identity_file) {
    parts.push('-i', shellQuote(String(remoteSsh.identity_file)));
  }
  parts.push(target, shellQuote(command));
  return {
    transport: 'ssh',
    target,
    command: parts.join(' ')
  };
}

export function routeAsrStrategy({ profile, hasSubtitleTrack = false }) {
  const strategy = profile?.asr_strategy || 'local_whisper';
  if (strategy === 'subtitle_first') {
    if (hasSubtitleTrack) {
      return {
        strategy: 'subtitle_only',
        runLocalWhisper: false,
        externalHook: null,
        reason: 'local-lite 命中内嵌/在线字幕轨，跳过本地转写'
      };
    }
    if (profile.external_asr_hook) {
      return {
        strategy: 'external_hook',
        runLocalWhisper: false,
        externalHook: profile.external_asr_hook,
        reason: 'local-lite 无字幕轨，转交外部 ASR 命令钩子'
      };
    }
    return {
      strategy: 'degraded_no_asr',
      runLocalWhisper: false,
      externalHook: null,
      reason: 'local-lite 无字幕轨且未配置 external_asr_hook，需降级或切换至 local-full / cloud-server'
    };
  }

  if (strategy === 'mac_mlx_or_whisper') {
    return {
      strategy: 'mac_mlx_or_whisper',
      runLocalWhisper: true,
      preferMlx: true,
      externalHook: null,
      reason: 'Apple Silicon Mac 优先尝试 mlx-whisper Metal 加速，未安装时自动回退 faster-whisper CPU int8'
    };
  }

  return {
    strategy: 'local_whisper',
    runLocalWhisper: true,
    preferMlx: false,
    externalHook: null,
    reason: `使用 ${profile?.name || 'local-full'} 本地 faster-whisper 转写`
  };
}

export async function buildProfileRoute({
  profileName = null,
  hasSubtitleTrack = false,
  config = null,
  env = process.env
} = {}) {
  const cfg = config || (await loadConfig(skillRootFrom(import.meta.url)));
  const profile = resolveProfile({ profileName, config: cfg, env });
  const asr = routeAsrStrategy({ profile, hasSubtitleTrack });
  return {
    profile,
    asr,
    frames: {
      extract: profile.extract_frames,
      ocr: profile.ocr_frames
    },
    runtime: {
      cpu_lock: profile.cpu_lock,
      transport: profile.remote_ssh?.enabled ? 'ssh' : 'local'
    }
  };
}

async function main() {
  const args = parseArgs();
  const hasSubtitleTrack = args['has-subtitle'] === 'true' || args['has-subtitle'] === true;
  const route = await buildProfileRoute({
    profileName: args.profile && args.profile !== true ? String(args.profile) : null,
    hasSubtitleTrack
  });
  if (args.out && args.out !== true) {
    await writeJson(path.resolve(String(args.out)), route);
  }
  process.stdout.write(`${JSON.stringify(route, null, 2)}\n`);
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
