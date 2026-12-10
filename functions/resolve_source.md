# resolve_source

## Purpose

把用户给的输入解析成一份可直接读取的本地媒体文件，并产出媒体元信息。不负责后续任何处理。

## Input

| Field | Required | Description |
|---|---:|---|
| `source` | yes | 本地视频路径，或常见视频站链接。 |
| `work_dir` | yes | 输出根目录。 |

## Output

| Field | Description |
|---|---|
| `source_media` | 本地可读的媒体文件绝对路径。 |
| `media_info` | `artifacts/media_info.json`：时长、是否有音视频轨、内嵌字幕轨列表、章节、画面尺寸。 |
| `title` | 用于标题的媒体名（文件名或视频标题）。 |

## Logic

1. `source` 是 http/https 链接时，执行 `node scripts/download_media.mjs --url <source> --outdir <work_dir>/artifacts/source`，得到 `source_media` 与 `source_info.json`。
   - 脚本内部用 `find_tool.mjs` 解析 yt-dlp 路径（沙箱里 `/usr/local` 不持久，工具应装在 `/workspace/.local/bin`）。
   - 失败时按脚本打印的「下一步」处理，不要用其他方式硬凑，也不要编造替代链接。
   - B 站等站点若返回 412，检查 `download.user_agent` 是否被改成了浏览器 UA —— 工具型 UA 才能过。
   - **B 站登录态**：CC 字幕轨和 1080P 都要 cookie。配置 `download.cookies_file`（cookies.txt 路径）或 `download.cookies_from_browser`（如 `chrome`），或临时用 `--cookies <路径>`（macOS 建议使用导出的 `cookies_file`，避免触发 Keychain 钥匙串弹窗）。
     没登录时 B 站只给到 720P、且**不返回字幕轨** —— 双路纠错会退化成单路，产物里 `correction_mode` 会标成 `asr_only`。
2. `source` 是本地路径时，直接作为 `source_media`；文件不存在则报错停止。
3. 执行 `node scripts/probe_media.mjs --input <source_media> --out <work_dir>/artifacts/media_info.json`。
4. `media_info.duration` 为 0 或没有音轨时，报错停止并说明原因。
5. 只向后续步骤暴露 `source_media` 和 `media_info`，不要把媒体元信息的全文复制进上下文。

## Errors

| Code | When |
|---|---|
| `[SOURCE_NOT_FOUND]` | 本地路径不存在。 |
| `[DOWNLOAD_FAILED]` | 链接下载失败。 |
| `[YT_DLP_MISSING]` | 环境缺少 `yt-dlp`。 |
| `[NO_AUDIO_TRACK]` | 媒体没有音频轨，无法转写。 |

## Observability

记录 `source_media`、`duration`、`subtitle_track_count`、`duration_ms`。
