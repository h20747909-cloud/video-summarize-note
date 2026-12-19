---
name: video-to-notes-layered
description: 把视频变成知识库条目或轻量笔记：支持并行子代理 / 串行批处理 / 单段直通三种执行器适配（兼容 Hermes、Claude Code、OpenCode 等），支持 local-lite / cloud-server / local-full 端云算力预设，支持本地 Markdown、摘要卡片、分类知识库与飞书云文档多出口交付。
---

# video-to-notes-layered

## Goal
把一个视频文件或视频链接，变成结构化笔记与可读逐字稿，并按需交付到本地知识库、IM 摘要卡片或飞书云文档。

两份核心产物：
- `notes.md` —— 总结稿：章 → 小节的多级编号结构（`一、` / `1.1` / `1.1.1`），正文是段落、表格、引用块与关键画面，结尾可带「人物事件速查表」「核心论点」两个附录
- `transcript.md` —— 文字稿：按话题分节（标题带时间范围），成段的可读正文，关键句加粗、金句独立成引用块，每段标出可回溯的时间戳

不做的事：不翻译原视频、不改写视频内容、不生成视频本身。

## Principles
1. **执行器解耦（适配多种 Agent 框架）**。通过 `scripts/execution_adapter.mjs` 在三种模式间路由：
   - `subagent`：并行派发 `sub-skills/segment-worker/SKILL.md`（适配 Hermes 等支持 sub-agent 的框架）。
   - `serial-batch`：本地或 SSH 远端串行批处理全部确定性脚本，主 Agent 只做最终汇总（适配 Claude Code、MiniMax Code、OpenCode 等无 sub-agent 框架）。
   - `single-pass`：短视频单段直通，跳过切段与派发开销。
   - **长任务边界**：在有 Turn 超时限制的编排器（如 OpenClaw 心跳 ≤ 3 分钟）中，禁止在心跳 turn 里跑下载、转写或抽帧，重活必须走后台异步任务或独立 `automations`。本 skill 自带的后台执行器是 `scripts/job_runner.mjs`（契约见 `functions/run_background_job.md`）：把 Step 1–3 的确定性步骤放后台跑完，到模型写作边界停机交接，模型写完再 `resume` 续跑，全程只占用一次 `start` + 一次 `resume` 的上下文。
2. **端云混合算力预设（Profiles）**。通过 `scripts/profile_router.mjs` 读取 `pipeline-config.json` 的 `profiles`（可用 `--profile` 或 `V2N_PROFILE` 切换）：
   - `local-lite`：在线/内嵌 CC 字幕优先，无字幕时走可插拔外部 ASR 钩子（零本地重算力消耗）。
   - `cloud-server`：高配云主机或通过 SSH 远端全速执行 `faster-whisper` + 抽帧 + OCR（关闭单核锁）。
   - `local-full`（默认）：1 核 / 3GB 小服务器安全模式，全套本地离线转写与抽帧，共用 CPU 锁（`scripts/resource_lock.mjs`）串行防止 OOM。
   - `mac-silicon`：Apple Silicon Mac（M1–M4）本地模式，工具链自动兼容 `/opt/homebrew/bin`，优先尝试 `mlx-whisper` Metal 加速，未安装时平滑回退 `faster-whisper` CPU int8。
3. **多出口插件化交付（Delivery Exporters）**。通过 `scripts/deliver_output.mjs` 按需组合交付出口：
   - `local-markdown`（默认）：输出 `notes.md`、`transcript.md`、`assets/`（适配 Obsidian / Logseq）。
   - `archive-library`（默认）：按 `references/taxonomy.json` 分类归档并刷新知识库索引 `index.md`。
   - `summary-card`（可选）：生成精简 `summary-card.md` 供 IM 机器人直接回复。
   - `feishu-doc`（可选，环境门控）：原 `lark-note-publish` 已内置合并到 `scripts/feishu/` 与 `references/feishu/`。**非飞书环境且未要求发布飞书时，直接跳过并禁止读取 `functions/publish_to_feishu.md` 与 `references/feishu/*`**；仅在飞书环境或用户明确要求时按 `delivery.feishu.adapter` 路由执行。
4. **首次使用必须先过 Onboarding Gate，未对齐前禁止开跑**。跑 `scripts/self_check.mjs` 体检环境，并在首次运行时通过 `ask_user` 一次性对齐 6 项契约：`active_profile`、`workspace.work_root`（与 `library.root` 物理隔离）、`library.root`、`whisper.model`、`download.cookies_file`（可选，不配则显式确认单路 `asr_only`）以及 `delivery.default_targets` / `delivery.feishu`。全部写回 `references/pipeline-config.json` 并标记 `--complete-onboarding` 后，后续运行不再重复提问。
5. **单一真源约束**。`references/pipeline-config.json` 是所有路径、Cookies、模型参数、切段规则与命名模式（如抽帧 `%05d`）的单一真源。如果宿主环境（如 OpenClaw）拆出了独立的下载、工具链或飞书发布子技能，也必须直接读取本配置，不得在外部各自硬编码路径或参数。
6. **渐进式披露是硬约束，不是建议**。
   - L0 常驻：只有本文件。
   - L1 契约：`functions/*.md` 与 `references/dispatch-template.md`、`references/note-schema.md`。按需加载，读完即止。
   - L2 执行手册：`sub-skills/segment-worker/`。`subagent` 模式下主 agent 不读，由子 agent 自己读。
   - L3 脚本：`scripts/*.mjs`。只跑命令行，不读源码。
7. **主 agent 不读逐字稿正文**。逐字稿全文只由 `stitch_transcript` 脚本消费；主 agent 只读各段的 `summary.json` 或 `asr.slim.json` 模型视图。
8. **内容归模型，格式归脚本**。模型产出结构化 JSON，脚本负责渲染、时间戳、图片引用、分类与多出口交付。

## References
| Resource | Load Timing | Purpose |
|---|---|---|
| `pipeline_config` | On demand | 全 skill 固定参数、执行器模式、算力 Profile、路径与交付出口的单一真源。 |
| `dispatch_template` | On subagent dispatch | `subagent` 模式下派发子 agent 前的填空模板。 |
| `note_schema` | Before `compose_notes` | 笔记 JSON schema 与 `notes.md` 结构。 |
| `transcript_schema` | On boundary error | 逐字稿分段字段定义。 |
| `correction_policy` | Segment processing | 通用纠错纪律：允许改什么、不许改什么、主题线索、`source` 标注。 |
| `dual_path_policy` | Segment processing | 双路比对流程与冲突字段；仅当有内嵌字幕轨时才读。 |
| `glossary` | Segment processing | 专有名词与术语表。 |
| `taxonomy` | Before `tag_and_archive` | 分类目录表与关键词规则。 |
| `feishu_publish_docs` | On `publish_to_feishu` | 内置飞书参考（`references/feishu/lark-cli-commands.md`、`scopes.md`）。**仅飞书环境且启用 `feishu-doc` 时按需读取；非飞书环境禁止读取。** |
| `segment_worker_manual` | Sub-agent only | 子 agent 执行手册，位于 `sub-skills/segment-worker/SKILL.md`。 |
| `run_background_job` | On long jobs | 后台作业执行器契约：后台跑确定性流水线、模型写作边界停机交接、`resume` 断点续跑。 |

## External Inputs
| Field | Source | Description |
|---|---|---|
| `source` | user | 本地视频路径或视频站链接。 |
| `work_dir` | derived | 临时工作目录，固定从 `<workspace.work_root>/<视频名>/` 派生（禁止放在 `library.root` 内，也不依赖当前 CWD）。 |
| `execution_mode` | user / config | `auto`、`subagent`、`serial-batch` 或 `single-pass`；默认 `auto`。 |
| `profile` | user / env / config | 算力预设：`local-lite`、`cloud-server`、`mac-silicon` 或 `local-full`；默认 `local-full`。 |
| `cookies_file` | user / config | B 站/YouTube 登录态 `cookies.txt` 路径；未配置则按 720P + 单路 ASR 运行。 |
| `delivery_targets` | user / config | 交付出口组合，如 `local-markdown,summary-card`；默认 `local-markdown,archive-library`。 |
| `asr_language` | user | 语种提示，如 `zh`、`en`；不传则自动识别。 |
| `asr_model` | user / config | 转写模型；首次启动在 Step 0 确认并写回配置。 |
| `library_root` | user / config | 启用 `archive-library` 时的归档根目录；首次启动在 Step 0 确认并写回配置。 |

## Execution Pipeline
| Step | Function | Input | Output |
|---|---|---|---|
| 0 | `self_check` | `skill_root` + `profile` | `selfcheck.json` + 6 项首次初始化对齐（Onboarding Gate） |
| 1 | `resolve_source` | `source` | `media_info` + `source_media` |
| 2 | `plan_segments` | `media_info` | `segment_plan` |
| 2.5 | `select_execution_mode` | `segment_plan` + 宿主能力 + `profile` | `execution_plan`（`subagent` / `serial-batch` / `single-pass`） |
| 3 | `process_segment` | `execution_plan` | `part_result[]` |
| 4 | `stitch_transcript` | `part_result[]` | `transcript` |
| 5 | `compose_notes` | `part_result[]` + `transcript` | `notes_content` |
| 6 | `verify_and_export` | `notes_content` + `transcript` | `notes.md` + `transcript.md` + `verify.json` |
| 7 | `deliver_output` | `notes.md` + `transcript.md` + `targets` | `delivery_report.json`（含本地 Markdown / 摘要卡片 / 归档索引） |
| 8 | `publish_to_feishu`（飞书环境可选） | `archived_to` | 飞书云文档 + 回写的 `feishu_url`（非飞书环境跳过） |

Step 7 底层会按需调用 `tag_and_archive`（分类打标、不覆盖归档、刷新 `index.md`），也可仅输出 `local-markdown` 或 `summary-card`。

长视频或 turn 受限的环境把 Step 1–3 交给后台：`node scripts/job_runner.mjs start --source <url|path>` 起后台作业（详见 `functions/run_background_job.md`）。它会跑完下载、探测、切段、切片、转写链与抽帧 / OCR，停在「等模型写作」的交接点；模型按交接提示词写完分段产物与成稿编辑层后，`node scripts/job_runner.mjs resume <作业目录>` 继续 Step 4–7 直到交付。

## Output Scope
本 skill 会在 `work_dir`（位于 `workspace.work_root` 下）创建：`notes.md`、`transcript.md`、`summary-card.md`（若启用）、`assets/`、`artifacts/`、`logs/runs/`。走后台作业时另有 `artifacts/job.json`（状态机）与 `logs/job.log`、`artifacts/writing/`（交接提示词）。不会修改 `source_media` 指向的文件。
启用 `archive-library` 时会在 `library.root`（独立于 `work_root`）下创建 `<分类>/<视频名>/` 与 `index.md`；同名目录自动加序号，不会覆盖已有归档。

## 参考
仓库：https://github.com/h20747909-cloud/video-summarize-note 完整说明与改进路线：`docs/说明与改进.md`。
