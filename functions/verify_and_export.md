# verify_and_export

## Purpose

校验笔记与逐字稿的一致性，确认产物齐备后收尾。

## Input

| Field | Required | Description |
|---|---:|---|
| `notes_content` | yes | `artifacts/notes.content.json`。 |
| `transcript` | yes | `artifacts/transcript.json`。 |
| `media_info` | yes | 媒体元信息。 |
| `work_dir` | yes | 输出根目录。 |

## Output

| Field | Description |
|---|---|
| `verify_result` | `artifacts/verify.json`：错误与警告清单。 |
| `notes_md` | `work_dir/notes.md`。 |
| `transcript_md` | `work_dir/transcript.md`。 |

## Logic

1. 执行 `node scripts/verify_notes.mjs --content <notes_content> --transcript <transcript> --media-info <media_info> --summaries <artifacts/cut> --out <work_dir>/artifacts/verify.json`。
   - `--summaries` 给出后才会校验 `details` 通道：某段没交 details 直接报 `DETAILS_EMPTY`（**错误级**）—— 那是执行细节的唯一通道，丢了就是静默失败。
2. `errors` 非空时，逐条修复后重跑校验，不要带着错误交付：
   - `QUOTE_NOT_IN_TRANSCRIPT` → 换一条能在逐字稿中定位的金句，或删掉该金句。
   - `TIMESTAMP_OUT_OF_RANGE` → 修正时间戳。
   - `IMAGE_MISSING` → 修正图片相对路径，或移除该图片条目。
   - `EMPTY_SECTION` → 补内容块或删掉该小节。
   - `TABLE_ROW_MISMATCH` → 表格某行的列数与表头不一致，补齐或删列。
   - `DETAILS_EMPTY` → 回到对应段的 `summary.json`，把该段真实出现的命令名、文件名、具体数字补进 `details`。
3. `warnings` 只提示不阻断，但要逐条看一眼：
   - `POINT_NOT_IN_TRANSCRIPT` —— 要点与逐字稿的字符重合度低于 `notes.grounding_min_ratio`。**要点是概括句，天然比原文少字**，轻微偏低很正常；明显为 0 才要去查是不是编的。
   - `IMAGE_DENSITY_LOW` —— 图片数低于按时长折算的目标。纯口播视频是正常的；有画面的视频就该补。
   - `SECTION_GAP` —— 小节之间有超过 10 分钟的空洞。
4. 执行 `node scripts/measure_notes.mjs --content <notes_content> --transcript <transcript> --media-info <media_info> --summaries <artifacts/cut> --out <work_dir>/artifacts/metrics.json`，把效果指标落盘：
   - `point_grounding_rate` —— 要点能在逐字稿里找到出处的比例
   - `point_timestamp_error_median` / `_p95` —— 要点时间戳与它真正出处的偏差
   - `details_coverage` —— 子 agent 交上来的执行细节，有多少真的进了笔记
   - `quote_locatable_rate` / `image_density` / `section_gap_count`
   这份 metrics 是「效果到底怎么样」的唯一可复跑证据，交付时一并说明。
5. 确认 `work_dir` 下存在 `notes.md`、`transcript.md`、`assets/`、`artifacts/`，缺 `assets/` 时创建空目录。
6. 向用户交付时说明：产物路径、段落数、是否全部成功、有哪些降级段。
7. 交付前接着跑 `tag_and_archive`：打上分类标签并归档到参考目录。

## Errors

| Code | When |
|---|---|
| `[VERIFY_FAILED]` | 校验存在 error。 |
| `[EXPORT_INCOMPLETE]` | 产物文件缺失。 |

## Observability

记录 `error_count`、`warning_count`、`artifact_paths`、`duration_ms`。
