# process_segment

## Purpose

把一个语义段派发给子 agent 处理，收回该段的逐字稿、段级摘要、要点与选图提议。本 function 只做调度，不做内容加工。

## Input

| Field | Required | Description |
|---|---:|---|
| `segment_plan` | yes | `plan_segments` 产出的段条目，含 `part_id` / `start` / `end` / wav 路径。 |
| `work_dir` | yes | 输出根目录。 |

## Output

| Field | Description |
|---|---|
| `part_result` | `{ part_id, status, summary, keypoints[], quotes[], images[], notes }` —— 子 agent 回执。 |

## Logic

1. Read `references/dispatch-template.md`，用本段参数把占位符替换掉。
2. 用 `task` 工具把填好的指令派发给一个子 agent。
3. 段数超过并发上限时分批派发，不要一次全部启动。
   - **重活是串行的**：转写、抽帧、OCR 三件事共用一把 CPU 锁（`scripts/resource_lock.mjs`，锁在状态目录里）。目标机器只有 1 核 / 3GB，并行跑会撑爆内存、把唯一的核抢成时间片。子 agent 之间会**排队**，这是正常的，别以为卡住了。
   - 子 agent 里的 LLM 调用是远程的，可以并行；只有吃本机 CPU/内存的步骤排队。
4. 收到回执后只做字段齐备性校验：`part_id` 匹配、`status` 在 `ok` / `degraded` / `failed` 之内。
   - 回执里的 `keypoints` / `details` **必须带 `t`**（全局秒）—— 主 agent 按 `t` 机械落位，不用回查逐字稿。缺 `t` 的要点会被主 agent 猜时间戳，准确性会掉。
   - 回执里的 `correction_mode` 要填：`dual_path`（有字幕轨，做了双路比对）或 `asr_only`（只有本地转写 + 低置信重转）。这个字段让「哪几段没有双路保障」在产物里看得见。
5. **不要读取子 agent 的逐字稿正文**，也不要读 `sub-skills/` 下的任何文件。
6. 把所有 `part_result` 收集成数组交给 `stitch_transcript` 与 `compose_notes`。
7. 某段 `status=failed` 时：重试一次；仍失败则标记该段为 `degraded` 并继续，最终在笔记中注明该段缺失，不要静默跳过。

## Errors

| Code | When |
|---|---|
| `[DISPATCH_FAILED]` | 子 agent 派发或返回失败。 |
| `[PART_RESULT_INVALID]` | 回执缺少必需字段。 |

## Observability

记录 `part_id`、`status`、回执字数、`duration_ms`。
