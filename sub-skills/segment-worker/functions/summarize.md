# summarize

## Purpose

把本段逐字稿浓缩成段级摘要、要点与金句，并组装回执。

## Input

| Field | Required | Description |
|---|---:|---|
| `transcript_json` | yes | `part-NN.transcript.json`。 |
| `selected_images` | yes | 入选图片清单。 |
| `part_id` | yes | 本段标识。 |

## Output

| Field | Description |
|---|---|
| `summary_json` | `part-NN.summary.json`，含 `summary` / `keypoints` / `details` / `quotes` / `images`。 |
| `receipt` | 回给主 agent 的 JSON。 |

## Logic

1. Write `summary.json`：
   - `summary` —— 150–300 字，覆盖本段讲了什么、按什么顺序讲的、结论是什么。
   - `keypoints` —— 5–8 条，每条一句，不重复摘要里的原句。**每条都要带 `t`**：`{ "text": "...", "t": 123.4 }`。
   - `quotes` —— 0–3 条原文摘句，`text` 必须能在逐字稿里逐字找到，`t` 用全局时间戳。
   - `images` —— 从入选图片里挑，`file` 用相对 `work_dir` 的路径，附 `caption` 与 `t`。
   - `details` —— **给主 agent 保留的执行细节**：具体命令、文件名、路径、插件名、工具名、具体数字与限制值。
     形如 `{ "kind": "command|filename|path|tool|plugin|number|term|other", "text": "...", "t": 123.4, "note": "..." }`。
     只写逐字稿里真实出现的，不要推测；summary 里概括过的不必重复。
     **主 agent 不读逐字稿正文，details 是它唯一能拿到这类细节的通道 —— 这一项写漏了，主 agent 的笔记就会丢掉命令名、文件名这类信息。**
2. **`keypoints[].t` 与 `details[].t` 是视频全局秒** —— 和逐字稿同一条时间轴，不是段内相对时间。
   **你本来就手握本段逐字稿，写 `t` 是零成本的**：每条要点对应哪一句，你一眼就知道。别留空、别估。
   主 agent 靠 `t` 机械落位 —— 有了 `t`，它把要点按时间放进章节就行，不用回查逐字稿找位置；没有 `t`，它只能编一个时间戳。
3. `status` 取值：
   - `ok` —— 转写、纠错、选图都完成。
   - `degraded` —— 某一步降级（只有 ASR、没有字幕轨可比对、OCR 不可用等）。
   - `failed` —— 拿不到逐字稿。
4. 回执 JSON 与 `summary.json` 内容一致，但 `images` 只给路径列表即可。
5. **只回这段 JSON，不要把逐字稿正文贴回给主 agent。** 主 agent 的上下文预算靠这条纪律守住。

## Errors

| Code | When |
|---|---|
| `[SUMMARY_INVALID]` | 产出不符合 schema。 |
| `[QUOTE_UNLOCATABLE]` | 金句在逐字稿中找不到出处。 |

## Observability

记录 `summary_chars`、`keypoint_count`、`quote_count`、`image_count`、`duration_ms`。
