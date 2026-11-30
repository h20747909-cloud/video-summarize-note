# stitch_transcript

## Purpose

把各段的逐字稿拼成一份完整的、带全局时间戳的逐字稿，并渲染出 `transcript.md`。

## Input

| Field | Required | Description |
|---|---:|---|
| `part_result` | yes | `process_segment` 收集到的回执数组。 |
| `cut_manifest` | yes | `artifacts/cut/cut_manifest.json`。 |
| `work_dir` | yes | 输出根目录。 |

## Output

| Field | Description |
|---|---|
| `transcript` | `artifacts/transcript.json`：全局分段数组 + 边界记录。 |
| `transcript_md` | `transcript.md`：人读逐字稿。 |

## Logic

1. 执行 `node scripts/stitch_transcript.mjs --dir <work_dir>/artifacts/cut --manifest <cut_manifest> --out <work_dir>/artifacts/transcript.json --md <work_dir>/transcript.md`。
2. 脚本按段顺序读取 `part-NN.transcript.json`，缺失时降级用 `part-NN.asr.json`。
3. 重叠区去重由脚本完成：后一段中点落在前一段结束时间之前的分段判为重复并丢弃。
4. 查看脚本输出的 `boundaries`：若某处 `needs_join=true`，说明切分把一句话切断了。
   - 此时用 Read 带 `offset`/`limit` 只读那两段的对应区间，人工补一句连贯的过渡句。
   - 只修这几处，不要通读全文。
5. `degraded_parts` 非空时，在 `transcript.md` 顶部注明哪几段未经模型纠错。

## Errors

| Code | When |
|---|---|
| `[STITCH_FAILED]` | 拼接脚本失败。 |
| `[BOUNDARY_UNRESOLVED]` | 边界句子无法修复。 |

## Observability

记录 `segment_count`、`merged_segment_count`、`needs_join_count`、`degraded_parts`、`duration_ms`。
