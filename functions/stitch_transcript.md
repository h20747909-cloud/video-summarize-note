# stitch_transcript

## Purpose

把各段的逐字稿拼成一份完整的、带全局时间戳的逐字稿，并渲染出人能读的「文字稿」。

## Input

| Field | Required | Description |
|---|---:|---|
| `part_result` | yes | `process_segment` 收集到的回执数组。 |
| `cut_manifest` | yes | `artifacts/cut/cut_manifest.json`。 |
| `work_dir` | yes | 输出根目录。 |

## Output

| Field | Description |
|---|---|
| `transcript` | `artifacts/transcript.json`：全局分段数组 + 已合并的小节 + 边界记录。 |
| `transcript_md` | `transcript.md`：人读文字稿（分节 + 成段正文）。 |

## Logic

1. 执行 `node scripts/stitch_transcript.mjs --dir <work_dir>/artifacts/cut --manifest <cut_manifest> --out <work_dir>/artifacts/transcript.json --md <work_dir>/transcript.md [--media-info <media_info>]`。
2. 脚本按段顺序读取 `part-NN.transcript.json`，缺失时降级用 `part-NN.asr.json`。
3. 重叠区去重由脚本完成：后一段中点落在前一段结束时间之前的分段判为重复并丢弃。
4. **小节合并**：各段回执里的 `sections[]` 按时间排序合并 —— 标题指同一话题就合成一个，不同就把后一个的起点裁到前一个终点之后（重叠区内容已由前段保留）。
5. **成段**：分段按标点与停顿拼成段落，每段带起始时间戳；金句从段落里摘出来做引用块；`emphasis` 里的原句加粗；`gaps` 渲染成「转写断点」。
6. 查看脚本输出的 `boundaries`：若某处 `needs_join=true`，说明切分把一句话切断了。
   - 此时用 Read 带 `offset`/`limit` 只读那两段的对应区间，人工补一句连贯的过渡句。
   - 只修这几处，不要通读全文。
   - **`needs_join` 只是「可能被切断」的提示，不等于那里缺内容。**「转写断点」只由子 agent 明确写进 `gaps` 的位置渲染 —— 别自己加。
7. `degraded_parts` 非空时，在 `transcript.md` 顶部注明哪几段未经模型纠错。

## Errors

| Code | When |
|---|---|
| `[STITCH_FAILED]` | 拼接脚本失败。 |
| `[BOUNDARY_UNRESOLVED]` | 边界句子无法修复。 |

## Observability

记录 `segment_count`、`section_count`、`merged_segment_count`、`needs_join_count`、`degraded_parts`、`duration_ms`。
