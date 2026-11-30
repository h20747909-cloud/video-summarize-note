#!/usr/bin/env node
/**
 * resource_lock.mjs — CPU 重活的互斥锁。
 *
 * 目标运行环境是 1 核 / 3GB 的小服务器。转写（faster-whisper，几百 MB 内存 + 满核）、
 * 抽帧（ffmpeg 解码）、OCR（tesseract）三件事**并行跑会出事**：
 *   - 内存：3GB 里塞不下两个几百 MB 的进程；
 *   - 核：只有一个核，并行只是把时间片切碎，总时长不变还互相拖慢。
 *
 * 所以这三个脚本共用一把锁，锁放在**状态目录**里（不是 work_dir 里）：
 * 同一台机器上同时跑两个视频也会互相排队 —— 在单核机器上这正是想要的行为。
 *
 * 锁文件里写着 pid 与时间戳；超过 staleSeconds 还没释放的锁会被后来的进程抢走
 * （进程被 kill -9 之后的僵尸锁）。
 */
import path from 'node:path';
import { open, stat, unlink } from 'node:fs/promises';
import { loadConfig, resolveStateDir, skillRootFrom } from './lib.mjs';

/**
 * @param {string} lockPath 锁文件路径
 * @param {number} timeoutSeconds 最多等多久
 * @param {number} staleSeconds  锁存在多久算僵尸锁
 * @param {number} pollMs        重试间隔
 */
export async function acquireLock(lockPath, timeoutSeconds, staleSeconds = timeoutSeconds, pollMs = 2000) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  const payload = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(payload, 'utf8');
      await handle.close();
      return async () => {
        try { await unlink(lockPath); } catch { /* already gone */ }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // 僵尸锁：存在时间超过阈值就抢过来
      try {
        const info = await stat(lockPath);
        const ageSeconds = (Date.now() - info.mtimeMs) / 1000;
        if (ageSeconds > staleSeconds) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch { /* 锁刚好消失，立刻重试 */ }
      if (Date.now() > deadline) {
        throw new Error(
          `[CPU_LOCK_TIMEOUT] 等待 CPU 锁超过 ${timeoutSeconds}s（锁文件 ${lockPath}）。\n` +
          '下一步：确认没有卡住的转写/抽帧进程，必要时删除该锁文件后重试。'
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

/** 锁文件路径：<状态目录>/cpu.lock */
export async function cpuLockPath(skillRoot, config) {
  const runtime = (config && config.runtime) || {};
  const stateDir = await resolveStateDir(skillRoot, config?.self_check?.state_dir);
  return path.join(stateDir, 'cpu.lock');
}

/**
 * 在 CPU 锁内跑一段重活。锁被关掉（runtime.cpu_lock=false）时直接执行。
 * @param {(release: () => Promise<void>) => Promise<any>} fn
 */
export async function withCpuLock(fn, options = {}) {
  const skillRoot = options.skillRoot || skillRootFrom(import.meta.url);
  const config = options.config || (await loadConfig(skillRoot));
  const runtime = config.runtime || {};
  if (runtime.cpu_lock === false) return fn(async () => {});

  const lockPath = options.lockPath || (await cpuLockPath(skillRoot, config));
  const timeout = Number(options.timeoutSeconds ?? runtime.lock_timeout_seconds ?? 7200);
  const poll = Number(options.pollMs ?? runtime.lock_poll_ms ?? 2000);
  const release = await acquireLock(lockPath, timeout, timeout, poll);
  try {
    return await fn(release);
  } finally {
    await release();
  }
}
