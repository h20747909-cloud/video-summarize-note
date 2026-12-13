# plan_segments

## Purpose

根据媒体时长计算切段计划，决定后续有多少个语义段要派发。只做计算与切分，不做内容处理。

## Input

| Field | Required | Description |
|---|---:|---|
| `media_info` | yes | `resolve_source` 的产物。 |
| `work_dir` | yes | 输出根目录。 |

## Output

| Field | Description |
|---|---|
| `segment_plan` | `artifacts/plan.json`：段列表，每段含 `part_id` / `start` / `end` / `duration` / `merged_tail`。 |
| `cut_manifest` | `artifacts/cut/cut_manifest.json`：每段的音频文件路径与字幕轨信息。 |

## Logic

1. 执行 `node scripts/plan_segments.mjs --media-info <media_info> --out <work_dir>/artifacts/plan.json`。
2. 切段规则全部来自 `references/pipeline-config.json` 的 `segmentation` 段，脚本已实现，主 agent 不需要重算，只需在计划异常时核对：
   - 时长 ≤ `direct_max_seconds`（50 分钟）：**直接处理，不分割**，单段 `[0, duration]`。
   - `direct_max_seconds` < 时长 ≤ `split_min_seconds`（50–60 分钟的中间区间）：同样直接处理 —— 本地引擎没有单次时长上限，拆开没有收益。
   - 时长 > `split_min_seconds`（60 分钟）：按 `segment_seconds`（50 分钟）一段，相邻段重叠 `overlap_seconds`（1 分钟），每段起点 = 上一段终点往前 1 分钟。
   - 切完后**末段长度 < `min_tail_seconds`（20 分钟）就并入上一段**：上一段的终点延到视频结尾，被并掉的末段不再单独存在。
     - 例：100 分钟 → 原始 `[0,50]` `[49,99]` `[98,100]`，末段只有 2 分钟 → 并入 → 最终 `[0,50]` `[49,100]`。
     - 例：80 分钟 → `[0,50]` `[49,80]`，末段 31 分钟 ≥ 20 分钟 → 保持两段。
   - 计划里的 `decision` 字段会写清楚命中了哪条规则，计划异常时先看它。
3. 执行 `node scripts/cut_audio.mjs --input <source_media> --plan <plan.json> --media-info <media_info> --outdir <work_dir>/artifacts/cut`。
   - 链接输入时加上 `--source-dir <work_dir>/artifacts/source` —— 让脚本能找到下载下来的**外部字幕**（B 站的 CC 字幕），切片后作为 track 0。没有内嵌字幕轨时，这条路是双路纠错的唯一来源。
   - 加 `--video` 会额外切出 `part-NN.mp4` 视频分段（流拷贝，不重编码）。清单里的 `clip_start` 是该分段的真实起点，抽帧时要用它换算全局时间。
4. 从 `cut_manifest.json` 取出每段的 wav 路径（以及 `clip` / `clip_start`，如果切了视频）与字幕轨切片。
5. **不要**把整份 plan 的段内容抄进上下文，只保留段数、每段起止时间和 wav 路径。

## Errors

| Code | When |
|---|---|
| `[PLAN_FAILED]` | 切段规划失败。 |
| `[CUT_FAILED]` | ffmpeg 切音频失败。 |

## Observability

记录 `mode`（direct/segmented）、`segment_count`、每段 `start`/`end`、`duration_ms`。
