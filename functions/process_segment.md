# process_segment

## Purpose

通过执行器适配器（`subagent` / `serial-batch` / `single-pass`）处理切分后的视频语义段，收回每段的逐字稿、段级摘要、要点与选图提议。本 function 只做调度，不做内容加工。

## Input

| Field | Required | Description |
|---|---:|---|
| `segment_plan` | yes | `plan_segments` 产出的段条目，含 `part_id` / `start` / `end` / wav 路径。 |
| `execution_plan` | no | `select_execution_mode` 产出的执行计划；缺省时自动调用 `scripts/execution_adapter.mjs` 生成。 |
| `work_dir` | yes | 输出根目录。 |

## Output

| Field | Description |
|---|---|
| `part_result` | `{ part_id, status, sections[{title, start, end}], notes }` —— 各段回执数组。 |

## Logic

1. 若尚未生成 `execution_plan`，先执行 `node scripts/execution_adapter.mjs --plan <work_dir>/artifacts/segment_plan.json --work-dir <work_dir> --out <work_dir>/artifacts/execution_plan.json`。
2. 按 `execution_plan.mode` 分流执行：
   - **模式 A：`subagent`（并行子代理，适配 Hermes 等支持 sub-agent 的框架）**
     - Read `references/dispatch-template.md`，用 `batches[]` 里的每段参数替换占位符（含 `profile` / `asr_strategy` / `extract_frames` / `ocr_frames`，worker 按同一预设路由执行）。
     - 用 `task` 工具分批并发派发给子 agent，段数超过 `execution.max_parallel_subagents` 时分批派发。
     - `local-lite` 与开启 `remote_ssh` 的预设不走 `subagent`（`execution_adapter.mjs` 在 auto 下已改判 `serial-batch`，显式 `subagent` 会报 `[PROFILE_REQUIRES_SERIAL]`）。
     - **重活是串行的**：`local-full` 下转写、抽帧、OCR 共用 CPU 锁（`scripts/resource_lock.mjs`），子 agent 排队属正常现象；`cloud-server` 可关闭锁全速并发。
   - **模式 B：`serial-batch`（本地/远端串行批处理，适配 Claude Code / MiniMax Code / OpenCode 等无 sub-agent 框架）**
     - 依次执行 `execution_plan.tasks[]` 中每段的 `commands[]`（若启用了 `cloud-server` 的 SSH 远端配置，命令已自动包装为 `ssh` 远端执行）。
     - 命令链按预设生成：`local-full` 是 `asr_transcribe → flag_low_confidence → asr_retry`（无字幕轨也有低置信重转第二路）；`local-lite` 有字幕轨时是 `subtitle_to_asr`（把字幕切片写成 `part-NN.asr.json` + `.asr.slim.json` / `.asr.txt`，不再走 `align_transcripts` 双路比对）；无字幕且无钩子会在生成计划时直接报 `[LOCAL_LITE_NO_ASR_SOURCE]`。
     - 每段脚本跑完后，主 Agent 读取该段的 `asr.slim.json`（若 `local-lite` 有字幕则读字幕切片）、`align.json`（若有）与 `frames.json`（若开启抽帧），按 `references/correction-policy.md` 与 `references/note-schema.md` 写出 `part-NN.transcript.json`、`part-NN.summary.json`、`part-NN.images.json`，并整理出同结构的 `part_result` 回执。
   - **模式 C：`single-pass`（轻量单段模式，短视频直通）**
     - 当 `segment_count === 1` 时直接运行 `tasks[0].commands[]` 并在主上下文产出单段产物与回执，跳过切段与子代理派发开销。
3. 收到回执后只做字段齐备性校验：`part_id` 匹配、`status` 在 `ok` / `degraded` / `failed` 之内、`sections[]` 每项有 `title` / `start` / `end`。
   - 回执里的 `sections[].start` / `end` 必须是**全局秒**。主 agent 按 `t` 机械落位，不用回查逐字稿。
   - 回执里的 `correction_mode` 要填：`dual_path`（有字幕轨，做了双路比对）、`asr_only`（只有本地转写 + 低置信重转）或 `subtitle_only`（`local-lite` 仅用字幕轨）。
4. `subagent` 模式下**不要读取子 agent 的逐字稿正文**，也不要读 `sub-skills/` 下的任何文件。
5. 把所有 `part_result` 收集成数组交给 `stitch_transcript` 与 `compose_notes`。
6. 某段 `status=failed` 时：重试一次；仍失败则标记该段为 `degraded` 并继续，最终在笔记中注明该段缺失，不要静默跳过。

## Errors

| Code | When |
|---|---|
| `[DISPATCH_FAILED]` | 子 agent 派发或批处理命令返回失败。 |
| `[PART_RESULT_INVALID]` | 回执缺少必需字段。 |
| `[LOCAL_LITE_NO_ASR_SOURCE]` / `[PROFILE_REQUIRES_SERIAL]` | 执行计划生成阶段（同 `select_execution_mode`）拦截预设与执行模式冲突。 |

## Observability

记录 `mode`、`profile`、`part_id`、`status`、回执字数、`duration_ms`。
