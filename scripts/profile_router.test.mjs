import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveProfile,
  wrapSshCommand,
  routeAsrStrategy,
  buildProfileRoute
} from './profile_router.mjs';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function readSkillConfig() {
  return JSON.parse(await readFile(path.join(skillRoot, 'references', 'pipeline-config.json'), 'utf8'));
}

test('默认 active_profile 为 local-full，保持小内存串行安全', async () => {
  const cfg = await readSkillConfig();
  const profile = resolveProfile({ config: cfg, env: {} });
  assert.equal(profile.name, 'local-full');
  assert.equal(profile.asr_strategy, 'local_whisper');
  assert.equal(profile.cpu_lock, true);
  assert.equal(profile.extract_frames, true);
  assert.equal(profile.ocr_frames, true);
});

test('显式传参优先级高于环境变量 V2N_PROFILE', async () => {
  const cfg = await readSkillConfig();
  const p1 = resolveProfile({ config: cfg, env: { V2N_PROFILE: 'local-lite' } });
  assert.equal(p1.name, 'local-lite');

  const p2 = resolveProfile({ profileName: 'cloud-server', config: cfg, env: { V2N_PROFILE: 'local-lite' } });
  assert.equal(p2.name, 'cloud-server');
  assert.equal(p2.cpu_lock, false);
});

test('未知 profile 抛出 [UNKNOWN_PROFILE]', async () => {
  const cfg = await readSkillConfig();
  assert.throws(
    () => resolveProfile({ profileName: 'nonexistent', config: cfg, env: {} }),
    /UNKNOWN_PROFILE/
  );
});

test('local-lite 在有字幕轨时跳过本地 Whisper，无字幕且无钩子时降级提示', async () => {
  const cfg = await readSkillConfig();
  const lite = resolveProfile({ profileName: 'local-lite', config: cfg, env: {} });

  const withSub = routeAsrStrategy({ profile: lite, hasSubtitleTrack: true });
  assert.equal(withSub.strategy, 'subtitle_only');
  assert.equal(withSub.runLocalWhisper, false);

  const withoutSub = routeAsrStrategy({ profile: lite, hasSubtitleTrack: false });
  assert.equal(withoutSub.strategy, 'degraded_no_asr');
  assert.equal(withoutSub.runLocalWhisper, false);

  const withHook = routeAsrStrategy({
    profile: { ...lite, external_asr_hook: 'custom-asr-cli --audio {audio}' },
    hasSubtitleTrack: false
  });
  assert.equal(withHook.strategy, 'external_hook');
  assert.equal(withHook.externalHook, 'custom-asr-cli --audio {audio}');
});

test('wrapSshCommand 在 remote_ssh.enabled 为 true 时生成 ssh 包装命令', () => {
  const local = wrapSshCommand({ remoteSsh: { enabled: false, host: 'gpu.example' }, command: 'node a.mjs' });
  assert.equal(local.transport, 'local');
  assert.equal(local.command, 'node a.mjs');

  const remote = wrapSshCommand({
    remoteSsh: { enabled: true, host: 'gpu.example', user: 'ubuntu', port: 2222 },
    command: 'node a.mjs --part part-01'
  });
  assert.equal(remote.transport, 'ssh');
  assert.match(remote.command, /^ssh -p 2222 ubuntu@gpu\.example /);
  assert.match(remote.command, /node a\.mjs --part part-01/);
});

test('buildProfileRoute 汇总 asr / frames / runtime 路由结果', async () => {
  const cfg = await readSkillConfig();
  const route = await buildProfileRoute({
    profileName: 'local-lite',
    hasSubtitleTrack: true,
    config: cfg,
    env: {}
  });
  assert.equal(route.profile.name, 'local-lite');
  assert.equal(route.asr.strategy, 'subtitle_only');
  assert.equal(route.frames.extract, false);
  assert.equal(route.runtime.cpu_lock, false);
});

test('mac-silicon 预设开启 preferMlx 且关闭单核 cpu_lock', async () => {
  const cfg = await readSkillConfig();
  const route = await buildProfileRoute({
    profileName: 'mac-silicon',
    hasSubtitleTrack: false,
    config: cfg,
    env: {}
  });
  assert.equal(route.profile.name, 'mac-silicon');
  assert.equal(route.asr.strategy, 'mac_mlx_or_whisper');
  assert.equal(route.asr.preferMlx, true);
  assert.equal(route.asr.runLocalWhisper, true);
  assert.equal(route.runtime.cpu_lock, false);
});

test('不传 config 时 buildProfileRoute 自己从 skill 目录读取预设（不再报 UNKNOWN_PROFILE）', async () => {
  const route = await buildProfileRoute({ profileName: 'local-full', env: {} });
  assert.equal(route.profile.name, 'local-full');
  assert.equal(route.asr.strategy, 'local_whisper');
  assert.equal(route.frames.extract, true);
});

test('wrapSshCommand 用 POSIX 单引号转义远端命令，避免 $ / 反引号被远端 shell 展开', () => {
  const remote = wrapSshCommand({
    remoteSsh: {
      enabled: true,
      host: 'gpu.example',
      user: 'ubuntu',
      port: 22,
      identity_file: '/home/u/my key.pem'
    },
    command: "node a.mjs --title 'hi $HOME'"
  });
  assert.equal(remote.transport, 'ssh');
  assert.match(remote.command, /^ssh -i '\/home\/u\/my key\.pem' ubuntu@gpu\.example /);
  // 单引号被转义成 '\'' 后整条命令仍是一个远端 shell 参数
  assert.ok(remote.command.endsWith(" 'node a.mjs --title '\\''hi $HOME'\\'''"));
  assert.equal(remote.command.includes('"'), false);
});

test('profile_router CLI 不带 --profile 时也能读到配置并输出默认路由', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    path.join(skillRoot, 'scripts', 'profile_router.mjs')
  ], { maxBuffer: 4 * 1024 * 1024 });
  const route = JSON.parse(stdout);
  assert.equal(route.profile.name, 'local-full');
  assert.equal(route.asr.strategy, 'local_whisper');
});
