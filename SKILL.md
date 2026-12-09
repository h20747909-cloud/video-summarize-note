---
name: video-to-notes-layered
description: 把视频变成知识库里的一条条目：产出结构化笔记与逐字稿，本地 faster-whisper 转写（不调用任何云端 API），按参考目录打标签、归档进分类目录并刷新知识库索引。四层渐进式披露：主 agent 不读子 agent 的执行手册，也不读逐字稿正文。适用于长视频课程、讲座、访谈、演示录像的笔记化与沉淀；超过 60 分钟的视频自动切段并行处理。
---

# video-to-notes-layered

## Goal

把一个视频文件或视频链接，变成**知识库里的一条条目**。

两份可交付的产物：

- `notes.md` —— 总结稿：章 → 小节的多级编号结构（一、/ 1.1 / 1.1.1），正文是段落、表格、引用块与关键画面，结尾可带「人物事件速查表」「核心论点」两个附录
- `transcript.md` —— 文字稿：按话题分节（标题带时间范围），成段的可读正文，关键句加粗、金句独立成引用块，每段标出可回溯的时间戳

写完后按参考目录（`references/taxonomy.json`）打上分类标签，归档到知识库的对应分类目录，并刷新知识库索引。

**这个 skill 的价值有两层**：一是让人用更短的时间看懂一个视频（结构化、带时间戳、每条都能回溯到原视频那一秒）；二是让看过的视频**沉淀下来** —— 每条都带分类、标签、来源和时长，视频越多，库越厚。

不做的事：不翻译原视频、不改写视频内容、不生成视频本身。

## Principles

- **全流程本地跑，不访问任何云端 API。** 语音转写走本地 faster-whisper（`scripts/whisper_local.py`），不需要 API Key、端点或配额。
- **发布到飞书是唯一的例外，且必须由使用者明确要求才走。** Step 8 是可选步骤，走的是配套 skill `lark-note-publish`（不在本 skill 目录内）。它需要飞书应用的 scope 权限，本机当前**未开通** —— 缺权限时报 `[SCOPE_MISSING]` 并把申请链接给使用者，不要重试到成功为止。
- **目标运行环境是 1 核 / 3GB 内存的小服务器。** 默认值都按这个配置来：转写模型 `small`、候选帧缩到 320 宽、场景检测只解关键帧、抽帧上限 36 张。转写、抽帧、OCR 三件重活**共用一把 CPU 锁串行**（`scripts/resource_lock.mjs`）—— 并行会把 3GB 内存撑爆。
- **首次使用先自检，并且要问使用者用哪个模型。** 跑 `scripts/self_check.mjs`：它探测机器资源并给出模型建议，但**不替使用者拍板** —— 必须用 `ask_user` 让使用者选，然后 `--model <名字>` 写回配置。
- **渐进式披露是硬约束，不是建议。** 本 skill 分四层，主 agent 每一层只加载自己该读的。
  - L0 常驻：只有本文件。
  - L1 契约：`functions/*.md` 与 `references/dispatch-template.md`、`references/note-schema.md`。主 agent 按需读，每个文件读完即止。
  - L2 执行手册：`sub-skills/segment-worker/`。**主 agent 永远不读**，子 agent 自己 Read。
  - L3 脚本：`scripts/*.mjs`。谁都不读代码，只跑命令行。
- **主 agent 不读逐字稿正文。** 逐字稿全文只由 `stitch_transcript` 脚本消费；主 agent 只读各段的 `summary.json` 里的小节标题与时间范围。确实需要原文时，用 Read 带 `offset`/`limit` 读指定区间。
- **主 agent 不读 `sub-skills/` 下任何文件。** 子 agent 的执行细节由子 agent 自己加载。
- **内容归模型，格式归脚本。** 模型产出结构化 JSON，脚本负责渲染 markdown、时间戳格式、图片引用，保证多次运行格式一致。
- **确定性工作一律进 `scripts/`。** 环境自检、媒体探测、切段规划、音频切分、本地转写、字幕解析、双路对齐、抽帧去重、OCR、拼接、渲染、校验、分类、归档，全部是脚本。

## References

| Resource | Load Timing | Purpose |
|---|---|---|
| `pipeline_config` | On demand | 全 skill 固定参数的单一真源，脚本自动读取。 |
| `dispatch_template` | On dispatch | 派发子 agent 前的填空模板。 |
| `note_schema` | Before compose_notes | 笔记 JSON schema 与 notes.md 结构。 |
| `transcript_schema` | On boundary error | 逐字稿分段字段定义。 |
| `correction_policy` | Sub-agent only | 通用纠错纪律：允许改什么、不许改什么、主题线索、`source` 标注。 |
| `dual_path_policy` | Sub-agent only | 双路比对流程与冲突字段；仅当有内嵌字幕轨时才读。 |
| `glossary` | Sub-agent only | 专有名词与术语表。 |
| `taxonomy` | Before tag_and_archive | 分类目录表与关键词规则。 |
| `lark_note_publish` | On publish_to_feishu | 配套飞书 skill（`lark-note-publish`）里的命令与坑。**只在用户要求发布到飞书时才读。** |
| `segment_worker_manual` | Sub-agent only | 子 agent 执行手册，位于 `sub-skills/segment-worker/SKILL.md`。 |

## External Inputs

| Field | Source | Description |
|---|---|---|
| `source` | user | 本地视频路径或视频站链接。 |
| `work_dir` | derived | 输出根目录，默认 `<源文件名>/`。 |
| `report_mode` | user | `off`、`local` 或 `remote`；默认 `off`。 |
| `asr_language` | user | 语种提示，如 `zh`、`en`；不传则自动识别。 |
| `asr_model` | user | 转写模型；**首次启动必须由使用者确认**，自检会给建议值。 |
| `library_root` | user / config | 归档根目录；未配置时按 `tag_and_archive` 的规则处理。 |

## Execution Pipeline

| Step | Function | Input | Output |
|---:|---|---|---|
| 0 | `self_check` | `skill_root` | `selfcheck.json` + **模型确认**（要问使用者） |
| 1 | `resolve_source` | `source` | `media_info` + `source_media` |
| 2 | `plan_segments` | `media_info` | `segment_plan` |
| 3 | `process_segment` | `segment_plan` | `part_result[]` |
| 4 | `stitch_transcript` | `part_result[]` | `transcript` |
| 5 | `compose_notes` | `part_result[]` + `transcript` | `notes_content` |
| 6 | `verify_and_export` | `notes_content` + `transcript` | `notes.md` + `transcript.md` + `verify.json` |
| 7 | `tag_and_archive` | `notes.md` + `transcript.md` | `tag.json` + 归档目录 + 知识库索引 |
| 8 | `publish_to_feishu`（可选） | `archived_to` | 飞书云文档 + 回写的 `feishu_url` |

Step 3 对每一段并发派发一个子 agent；主 agent 只负责派发、等待、收集回执。
**转写本身是串行的** —— 脚本用一把共享的 CPU 锁把 ASR、抽帧、OCR 排队，避免在小内存机器上互相踩。

内容的分工：**子 agent 写内容**（切小节、成段落、整理表格与引用），**脚本做落位**（按时间戳归位），**主 agent 编结构**（把小节编成章、起标题）。主 agent 不读逐字稿正文。

## Output Scope

本 skill 会在 `work_dir` 下创建：`notes.md`、`transcript.md`、`assets/`（入选图片）、`artifacts/`（中间产物）、`logs/runs/`（运行日志）。不会修改 `source_media` 指向的文件。

Step 7 还会在**知识库根目录**下创建：分类子目录、每个视频的条目目录（`notes.md` / `transcript.md` / `assets/` / `meta.json`）、以及索引页 `index.md`（总览 + 每个分类一页）。已有归档不会被覆盖 —— 同名目录自动加序号。

## 参考

仓库：https://github.com/h20747909-cloud/video-summarize-note
完整说明与改进路线：`docs/说明与改进.md`（skill 目录里是 `references/` 体系，文档随仓库一起发布）。

Step 7 会在归档目录下创建分类子目录并写入 `notes.md` / `transcript.md` / `assets/` / `meta.json`；同名目录会自动加序号，不会覆盖已有归档。
