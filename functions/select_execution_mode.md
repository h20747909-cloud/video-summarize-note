# select_execution_mode

## Purpose

根据当前宿主 Agent 能力、分段数量与算力预设（Profile），通过适配器决定 Step 3 的执行模式（`subagent` / `serial-batch` / `single-pass`），使同一套流水线可无损运行在 Hermes、Claude Code、MiniMax Code、OpenCode 等不同 Agent 框架上。

## Input

| Field | Required | Description |
|---|---:|---|
| `segment_plan` | yes | `plan_segments` 产出的 `segment_plan.json` 路径。 |
| `work_dir` | yes | 输出根目录。 |
| `mode` | no | 显式指定 `auto` / `subagent` / `serial-batch` / `single-pass`，默认读 `execution.mode`。 |
| `supports_subagent` | no | 宿主 Agent 是否支持并行派发子代理（`true` / `false`）。**缺省按 `false` 处理**：无法确认宿主支持子代理时不假设它支持。 |
| `profile` | no | 算力预设名（`local-lite` / `cloud-server` / `local-full` / `mac-silicon`），默认读 `active_profile`。 |

## Output

| Field | Description |
|---|---|
| `execution_plan` | `artifacts/execution_plan.json`，含最终选定的 `mode`、`asr_strategy` 与可直接执行的任务清单（`batches` 或 `tasks`）。 |

## Logic

1. 执行路由脚本生成执行计划：
   ```bash
   node scripts/execution_adapter.mjs \
     --plan <work_dir>/artifacts/segment_plan.json \
     --work-dir <work_dir> \
     --supports-subagent <true|false> \
     --out <work_dir>/artifacts/execution_plan.json
   ```
   （如用户显式指定 `--mode` 或 `--profile`，一并传入）。
2. 自动判定规则（`mode=auto`）：
   - `segment_count <= execution.single_pass_max_segments`（短视频单段）→ `single-pass`（跳过切段与子代理派发开销，主流程直接处理）。
   - `segment_count > 1` 且宿主支持子代理（如 Hermes）→ `subagent`（按 `dispatch-template.md` 分批派发 `segment-worker`）。
   - `segment_count > 1` 且宿主不支持子代理（如普通 Claude Code / OpenCode / MiniMax Code）→ `serial-batch`（按 `tasks[]` 顺序在本地或 SSH 远端批处理完确定性脚本，主 Agent 只消费各段 `asr.slim.json` 摘要视图并生成 `summary.json`）。
   - **预设优先于宿主能力**：`local-lite` 与开启了 `remote_ssh` 的预设（如配了 SSH 的 `cloud-server`）强制走 `serial-batch`，即使宿主支持子代理 —— 预设里的 `subtitle_only` / `external_asr_hook` / SSH 包装只有命令规划路径才执行得了，改走 `subagent` 会被静默忽略。
   - `local-lite` 既没有字幕轨、也没配 `external_asr_hook` → 直接报 `[LOCAL_LITE_NO_ASR_SOURCE]`，不生成没有转写命令的「空计划」。
   - `subagent` 的 `batches[]` 每项都带 `profile` / `asr_strategy` / `extract_frames` / `ocr_frames`，worker 按同一路由执行。
3. 将 `execution_plan.mode` 与 `execution_plan.asr_strategy` 交给 `process_segment` 执行。

## Errors

| Code | When |
|---|---|
| `[UNKNOWN_EXECUTION_MODE]` | 传入了不在 `execution.supported_modes` 内的模式名。 |
| `[UNKNOWN_PROFILE]` | 传入了不在 `profiles` 内的算力预设名。 |
| `[LOCAL_LITE_NO_ASR_SOURCE]` | `local-lite` 既无字幕轨又未配置 `external_asr_hook`，没有可用的转写来源。 |
| `[PROFILE_REQUIRES_SERIAL]` | 预设需要命令规划路径（`local-lite` 或开启 `remote_ssh`），却被显式指定为 `subagent`。 |

## Observability

记录 `mode`、`profile`、`asr_strategy`、`segment_count`。
