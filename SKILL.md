---
name: video-to-notes-layered
description: 把视频变成知识库条目或轻量笔记：支持并行子代理 / 串行批处理 / 单段直通三种执行器适配（兼容 Hermes、Claude Code、OpenCode 等），支持 local-lite / cloud-server / local-full 端云算力预设，支持本地 Markdown、摘要卡片、分类知识库与飞书云文档多出口交付。
---

# video-to-notes-layered

## Goal

把一个视频文件或视频链接，变成**结构化笔记与可读逐字稿**，并按需交付到本地知识库、IM 摘要卡片或飞书云文档。

两份核心产物：

- `notes.md` —— 总结稿：章 → 小节的多级编号结构（一、/ 1.1 / 1.1.1），正文是段落、表格、引用块与关键画面，结尾可带「人物事件速查表」「核心论点」两个附录
- `transcript.md` —— 文字稿：按话题分节（标题带时间范围），成段的可读正文，关键句加粗、金句独立成引用块，每段标出可回溯的时间戳

不做的事：不翻译原视频、不改写视频内容、不生成视频本身。

## Principles

- **执行器解耦（适配多种 Agent 框架）。** 通过 `scripts/execution_adapter.mjs` 在三种模式间路由：
  - `subagent`：并行派发 `sub-skills/segment-worker/SKILL.md`（适配 Hermes 等支持 sub-agent 的框架）。
  - `serial-batch`：本地或 SSH 远端串行批处理全部确定性脚本，主 Agent 只做最终汇总（适配 Claude Code、MiniMax Code、OpenCode 等无 sub-agent 框架）。
  - `single-pass`：短视频单段直通，跳过切段与派发开销。
- **端云混合算力预设（Profiles）。** 通过 `scripts/profile_router.mjs` 读取 `pipeline-config.json` 的 `profiles`（可用 `--profile` 或 `V2N_PROFILE` 切换）：
  - `local-lite`：在线/内嵌 CC 字幕优先，无字幕时走可插拔外部 ASR 钩子（零本地重算力消耗）。
  - `cloud-server`：高配云主机或通过 SSH 远端全速执行 `faster-whisper` + 抽帧 + OCR（关闭单核锁）。
  - `local-full`（默认）：1 核 / 3GB 小服务器安全模式，全套本地离线转写与抽帧，共用 CPU 锁（`scripts/resource_lock.mjs`）串行防止 OOM。
  - `mac-silicon`：Apple Silicon Mac（M1–M4）本地模式，工具链自动兼容 `/opt/homebrew/bin`，优先尝试 `mlx-whisper` Metal 加速，未安装时平滑回退 `faster-whisper` CPU `int8`。
- **多出口插件化交付（Delivery Exporters）。** 通过 `scripts/deliver_output.mjs` 按需组合交付出口：
  - `local-markdown`（默认）：输出 `notes.md`、`transcript.md`、`assets/`（适配 Obsidian / Logseq）。
  - `archive-library`（默认）：按 `references/taxonomy.json` 分类归档并刷新知识库索引 `index.md`。
  - `summary-card`（可选）：生成精简 `summary-card.md` 供 IM 机器人直接回复。
  - `feishu-doc`（可选）：仅在用户明确要求发布到飞书时，走配套 skill `lark-note-publish`（缺权限报 `[SCOPE_MISSING]`，不强行重试）。
- **首次使用先自检，并且要问使用者用哪个模型（`local-full` / `cloud-server` 下）。** 跑 `scripts/self_check.mjs` 探测机器资源并给出建议，用 `ask_user` 让使用者确认后写回配置；`local-lite` 纯字幕模式下可跳过本地 Whisper 检查。
- **渐进式披露是硬约束，不是建议。**
  - L0 常驻：只有本文件。
  - L1 契约：`functions/*.md` 与 `references/dispatch-template.md`、`references/note-schema.md`。按需加载，读完即止。
  - L2 执行手册：`sub-skills/segment-worker/`。`subagent` 模式下主 agent 不读，由子 agent 自己读。
  - L3 脚本：`scripts/*.mjs`。只跑命令行，不读源码。
- **主 agent 不读逐字稿正文。** 逐字稿全文只由 `stitch_transcript` 脚本消费；主 agent 只读各段的 `summary.json` 或 `asr.slim.json` 模型视图。
- **内容归模型，格式归脚本。** 模型产出结构化 JSON，脚本负责渲染、时间戳、图片引用、分类与多出口交付。

## References

| Resource | Load Timing | Purpose |
|---|---|---|
| `pipeline_config` | On demand | 全 skill 固定参数、执行器模式、算力 Profile 与交付出口的单一真源。 |
| `dispatch_template` | On `subagent` dispatch | `subagent` 模式下派发子 agent 前的填空模板。 |
| `note_schema` | Before compose_notes | 笔记 JSON schema 与 notes.md 结构。 |
| `transcript_schema` | On boundary error | 逐字稿分段字段定义。 |
| `correction_policy` | Segment processing | 通用纠错纪律：允许改什么、不许改什么、主题线索、`source` 标注。 |
| `dual_path_policy` | Segment processing | 双路比对流程与冲突字段；仅当有内嵌字幕轨时才读。 |
| `glossary` | Segment processing | 专有名词与术语表。 |
| `taxonomy` | Before tag_and_archive | 分类目录表与关键词规则。 |
| `lark_note_publish` | On publish_to_feishu | 配套飞书 skill（`lark-note-publish`）里的命令与坑。**只在用户要求发布到飞书时才读。** |
| `segment_worker_manual` | Sub-agent only | 子 agent 执行手册，位于 `sub-skills/segment-worker/SKILL.md`。 |

## External Inputs

| Field | Source | Description |
|---|---|---|
| `source` | user | 本地视频路径或视频站链接。 |
| `work_dir` | derived | 输出根目录，默认 `<源文件名>/`。 |
| `execution_mode` | user / config | `auto`、`subagent`、`serial-batch` 或 `single-pass`；默认 `auto`。 |
| `profile` | user / env / config | 算力预设：`local-lite`、`cloud-server`、`mac-silicon` 或 `local-full`；默认 `local-full`。 |
| `delivery_targets` | user / config | 交付出口组合，如 `local-markdown,summary-card`；默认 `local-markdown,archive-library`。 |
| `asr_language` | user | 语种提示，如 `zh`、`en`；不传则自动识别。 |
| `asr_model` | user | 转写模型；本地转写首次启动由使用者确认。 |
| `library_root` | user / config | 启用 `archive-library` 时的归档根目录。 |

## Execution Pipeline

| Step | Function | Input | Output |
|---:|---|---|---|
| 0 | `self_check` | `skill_root` + `profile` | `selfcheck.json` + **模型确认**（本地转写时） |
| 1 | `resolve_source` | `source` | `media_info` + `source_media` |
| 2 | `plan_segments` | `media_info` | `segment_plan` |
| 2.5 | `select_execution_mode` | `segment_plan` + 宿主能力 + `profile` | `execution_plan`（`subagent` / `serial-batch` / `single-pass`） |
| 3 | `process_segment` | `execution_plan` | `part_result[]` |
| 4 | `stitch_transcript` | `part_result[]` | `transcript` |
| 5 | `compose_notes` | `part_result[]` + `transcript` | `notes_content` |
| 6 | `verify_and_export` | `notes_content` + `transcript` | `notes.md` + `transcript.md` + `verify.json` |
| 7 | `deliver_output` | `notes.md` + `transcript.md` + `targets` | `delivery_report.json`（含本地 Markdown / 摘要卡片 / 归档索引） |
| 8 | `publish_to_feishu`（可选） | `archived_to` | 飞书云文档 + 回写的 `feishu_url` |

Step 7 底层会按需调用 `tag_and_archive`（分类打标、不覆盖归档、刷新 `index.md`），也可仅输出 `local-markdown` 或 `summary-card`。

## Output Scope

本 skill 会在 `work_dir` 下创建：`notes.md`、`transcript.md`、`summary-card.md`（若启用）、`assets/`、`artifacts/`、`logs/runs/`。不会修改 `source_media` 指向的文件。

启用 `archive-library` 时还会在**知识库根目录**下创建分类子目录与 `index.md`；同名目录自动加序号，不会覆盖已有归档。

## 参考

仓库：https://github.com/h20747909-cloud/video-summarize-note
完整说明与改进路线：`docs/说明与改进.md`。
