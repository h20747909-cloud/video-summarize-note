# summarize

## Purpose

把本段逐字稿浓缩成小节：切分话题、写成段落、整理表格与引用，并组装回执。

## Input

| Field | Required | Description |
|---|---:|---|
| `transcript_json` | yes | `part-NN.transcript.json`。 |
| `selected_images` | yes | 入选图片清单。 |
| `part_id` | yes | 本段标识。 |

## Output

| Field | Description |
|---|---|
| `summary_json` | `part-NN.summary.json`，含 `sections[]` / `details[]` / `timeline[]` / `claims[]`。 |
| `receipt` | 回给主 agent 的 JSON。 |

## Logic

1. Write `summary.json`：
   - `sections[]` —— 按话题把本段切成 2–6 个小节。每个小节：
     - `title` —— 说清这一节在讲什么。
     - `start` / `end` —— **全局秒**，覆盖本节全部内容，不要留空档。
     - `paragraphs[]` —— 成文的叙述段（不是 bullet），每段带 `t`。
     - `lists[]` —— 内容本身是并列清单时才写。
     - `tables[]` —— 有可比数据时才写，**数字必须来自逐字稿**。
     - `quotes[]` —— 原文摘句，`text` 必须能在逐字稿里逐字找到，`t` 用全局时间戳。
     - `emphasis[]` —— 值得加粗的整句原文，同样必须逐字可找，一节最多 2 条。
     - `gaps[]` —— **确认缺料**的位置；静默和话题切换都不算。
     - `images[]` —— 从入选图片里挑，`file` 用相对 `work_dir` 的路径，附 `caption` 与 `t`。
   - `details[]` —— **给主 agent 保留的执行细节**：具体命令、文件名、路径、插件名、工具名、具体数字与限制值。
     形如 `{ "kind": "command|filename|path|tool|plugin|number|term|other", "text": "...", "t": 123.4, "note": "..." }`。
     只写逐字稿里真实出现的，不要推测；段落里已概括过的不必重复。
     **主 agent 不读逐字稿正文，details 是它唯一能拿到这类细节的通道 —— 这一项写漏了，主 agent 的笔记就会丢掉命令名、文件名这类信息。**
   - `timeline[]` —— 本段出现的人物/事件时间线（`time` / `name` / `meaning`），汇进成稿的速查表附表。
   - `claims[]` —— 本段的核心论点，汇进成稿的核心论点附表。
2. **`t` 一律是视频全局秒** —— 和逐字稿同一条时间轴，不是段内相对时间。
   **你本来就手握本段逐字稿，写 `t` 是零成本的**：每段对应哪一句，你一眼就知道。别留空、别估。
   主 agent 靠 `t` 机械落位 —— 有了 `t`，它把段落按时间放进小节就行，不用回查逐字稿找位置；没有 `t`，它只能编一个时间戳。
3. `status` 取值：
   - `ok` —— 转写、纠错、选图都完成。
   - `degraded` —— 某一步降级（只有 ASR、没有字幕轨可比对、OCR 不可用等）。
   - `failed` —— 拿不到逐字稿。
4. 回执 JSON 与 `summary.json` 内容一致，但只回小节的标题与时间范围。
5. **只回这段 JSON，不要把逐字稿正文贴回给主 agent。** 主 agent 的上下文预算靠这条纪律守住。

## Errors

| Code | When |
|---|---|
| `[SUMMARY_INVALID]` | 产出不符合 schema。 |
| `[QUOTE_UNLOCATABLE]` | 金句在逐字稿中找不到出处。 |

## Observability

记录 `section_count`、`paragraph_count`、`quote_count`、`image_count`、`duration_ms`。
