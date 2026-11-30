#!/usr/bin/env node
/**
 * download_media.mjs — 用 yt-dlp 下载远程视频，产出 source_media 与 source_info.json。
 *
 * 为什么需要显式 UA：
 *   B 站的 WAF 在机房 IP 上会把「浏览器 UA + 无 cookie」判成机器人，返回 HTTP 412。
 *   实测裸请求（无 UA）或 `yt-dlp/<version>` 这类工具型 UA 可以正常通过；
 *   yt-dlp 默认发浏览器 UA，反而被拦。
 *   UA 放在 pipeline-config.json 的 download.user_agent，可按站点覆盖。
 */
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import {
  parseArgs, requireArg, writeJson, run, loadConfig, skillRootFrom, sameFile
} from './lib.mjs';
import { fileURLToPath } from 'node:url';
import { findTool } from './find_tool.mjs';

async function main() {
  const args = parseArgs();
  const url = requireArg(args, 'url');
  const outdir = path.resolve(requireArg(args, 'outdir'));
  const config = await loadConfig(skillRootFrom(import.meta.url));
  const dl = config.download || {};

  const ytDlp = findTool('yt-dlp');
  if (!ytDlp) {
    throw new Error(
      '[YT_DLP_MISSING] 找不到 yt-dlp。\n' +
      '下一步：curl -fL -o /workspace/.local/bin/yt-dlp ' +
      'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp && chmod +x /workspace/.local/bin/yt-dlp'
    );
  }

  await mkdir(outdir, { recursive: true });

  const userAgent = args['user-agent'] && args['user-agent'] !== true
    ? String(args['user-agent'])
    : dl.user_agent;
  const format = args.format && args.format !== true ? String(args.format) : (dl.format || 'bv*[height<=1080]+ba/b[height<=1080]/b');
  const mergeFormat = dl.merge_output_format || 'mp4';
  const extraArgs = Array.isArray(dl.extra_args) ? dl.extra_args : [];

  // 登录态：B 站的 CC 字幕轨和 1080P 都要 cookie 才有。
  // 三种写法，优先级：命令行 > 配置 cookies_from_browser > 配置 cookies_file。
  const cookiesFile = args.cookies && args.cookies !== true ? String(args.cookies) : (dl.cookies_file || null);
  const cookiesBrowser = args['cookies-from-browser'] && args['cookies-from-browser'] !== true
    ? String(args['cookies-from-browser'])
    : (dl.cookies_from_browser || null);

  const cmdArgs = ['--no-warnings', '--user-agent', userAgent];
  if (dl.referer) cmdArgs.push('--referer', String(dl.referer));
  if (cookiesFile) cmdArgs.push('--cookies', String(cookiesFile));
  if (cookiesBrowser) cmdArgs.push('--cookies-from-browser', String(cookiesBrowser));

  // 字幕：B 站的 CC 字幕要登录态才有，但**拿到了就是双路纠错的第二路**，值得单独下。
  // B 站不返回 danmaku（弹幕 xml 不是字幕轨，不参与比对），所以语言列表里不带 all。
  const writeSubs = args['write-subs'] !== undefined
    ? args['write-subs'] !== 'false'
    : (dl.write_subs !== false);
  const subLangs = args['sub-langs'] && args['sub-langs'] !== true
    ? String(args['sub-langs'])
    : (dl.sub_langs || 'zh-Hans,zh-CN,zh-Hant,en');
  if (writeSubs) {
    cmdArgs.push('--write-subs', '--sub-langs', subLangs, '--convert-subs', 'srt');
  }

  cmdArgs.push(
    '-f', format,
    '--merge-output-format', mergeFormat,
    '--print-json',
    '-o', path.join(outdir, 'source.%(ext)s'),
    ...extraArgs,
    url
  );

  process.stdout.write(
    `[DOWNLOAD] ${ytDlp}\n[DOWNLOAD] format=${format} ua=${userAgent}` +
    `${cookiesFile ? ` cookies=${cookiesFile}` : ''}${cookiesBrowser ? ` cookies_from_browser=${cookiesBrowser}` : ''}` +
    `${writeSubs ? ` subs=${subLangs}` : ''}\n`
  );
  const result = await run(ytDlp, cmdArgs, { cwd: outdir, maxBuffer: 64 * 1024 * 1024 });

  if (!result.ok) {
    throw new Error(
      `[DOWNLOAD_FAILED] yt-dlp 退出码 ${result.code}\n` +
      `${String(result.stderr).split('\n').slice(-12).join('\n')}\n` +
      '下一步：核对 URL 是否有效；若是 B 站风控 412，确认 download.user_agent 未被改成浏览器 UA。'
    );
  }

  const jsonLine = result.stdout
    .split('\n')
    .filter((line) => line.trim().startsWith('{'))
    .pop();
  let info = {};
  try {
    info = jsonLine ? JSON.parse(jsonLine) : {};
  } catch { /* 拿不到元信息不影响下载结果 */ }

  const mediaPath = path.join(outdir, 'source.mp4');

  // 找下载到的字幕文件（B 站的 CC 字幕，登录态才有）
  let subtitleFile = null;
  try {
    const { readdir } = await import('node:fs/promises');
    const entries = await readdir(outdir);
    const candidates = entries.filter((f) => /\.(srt|vtt|ass|json)$/i.test(f) && !/^source\.(mp4|m4a|webm)$/i.test(f));
    if (candidates.length) {
      // 优先 srt / vtt（已被 --convert-subs 转过）
      const preferred = candidates.find((f) => /\.(srt|vtt)$/i.test(f)) || candidates[0];
      subtitleFile = path.join(outdir, preferred);
    }
  } catch { /* 目录读不到就算了 */ }

  await writeJson(path.join(outdir, 'source_info.json'), {
    url,
    title: info.title || null,
    duration: info.duration || null,
    uploader: info.uploader || null,
    upload_date: info.upload_date || null,
    webpage_url: info.webpage_url || url,
    format,
    user_agent: userAgent,
    cookies: cookiesFile || null,
    cookies_from_browser: cookiesBrowser || null,
    subtitle_file: subtitleFile,
    media: mediaPath,
    downloaded_at: new Date().toISOString()
  });

  process.stdout.write(
    `[DOWNLOAD] ok title=${info.title || '?'} duration=${info.duration || '?'}s -> ${mediaPath}\n` +
    (subtitleFile ? `[DOWNLOAD] subtitle -> ${subtitleFile}\n` : '[DOWNLOAD] 无字幕轨（未登录时 B 站不返回 CC 字幕）\n')
  );
}

if (sameFile(fileURLToPath(import.meta.url), process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
