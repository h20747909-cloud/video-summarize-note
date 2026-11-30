# reconcile

## Purpose

把 ASR 结果与内嵌字幕轨比对，判定每个可疑片段谁错，产出定稿逐字稿。

## Input

| Field | Required | Description |
|---|---:|---|
| `asr_result` | yes | `part-NN.asr.slim.json` —— **模型视图**，每个分段只有 `index` / `start` / `end` / `text` 四个字段。 |
| `asr_metrics` | no | `part-NN.asr.metrics.json` —— 置信度指标，**只在你要判断某段是否可疑时才读**；纠错本身用不到。 |
| `align_result` | yes | `part-NN.align.json`；无字幕轨时为 null。 |
| `correction_policy` | yes | 纠错策略路径（通用纪律），始终读。 |
| `dual_path_policy` | yes | 双路比对策略路径；**仅当有字幕轨时才读**。 |
| `glossary` | yes | 术语表路径。 |

## Output

| Field | Description |
|---|---|
| `transcript_json` | `part-NN.transcript.json`，每段带 `source` 与可选 `note`。 |

## Logic

1. 始终 Read `{{correction_policy}}`（通用纠错纪律）与 `{{glossary}}`；**仅当 `subtitle_track` 非 null 时**，先 Read `{{dual_path_policy}}`（比对方法、冲突块字段、判定顺序）。**策略文件是判据来源，不要凭直觉另立规则。**
2. 无字幕轨时：跳过比对，直接按主题线索做纠错，`source` 用 `corrected`（有改）或 `asr`（没改）。
3. 有字幕轨时：Read `align.json` 的 `conflicts` 数组，**按 `{{dual_path_policy}}` 的判定顺序逐条处理**：
   - `severity=typo` 的先处理 —— 通常是错别字，直接对照 `asr_block_text` 与 `subtitle_block_text`。
   - `severity=content` 的再看 —— 结合 `context_before` / `context_after` 判断这句在讲什么。
   - 三种 `kind`（`mismatch` / `asr_only` / `sub_only`）都要看，不要只处理 `mismatch`。
4. 判定时的主题线索按可信度取：标题 → 术语表 → 章节名 → 画面 OCR 文本 → 逐字稿高频实体。
5. 判不了的时候：采用 ASR 版本（时间戳更可靠），`source: corrected`，`note` 写明两种写法。
6. 只改错别字、同音字、专有名词写法、断句标点。**不改说话人归属、不删内容、不翻译、不润色成书面语。**
7. 输出 JSON 时 `segments` 必须与 `asr.slim.json` 的分段**一一对应**（同样的 index、同样的 start/end），这样拼接脚本才能对齐时间轴。
   - 冲突块的 `asr_segments[].index` 就是需要改的 ASR 分段序号。
   - **不要去读完整的 `part-NN.asr.json`** —— 里面每个分段多 6 个字段（置信度指标、说话人、来源标记），一段几百个分段就是上万 token 的纯噪声。模型视图 slim 版已经够用了。
8. 纠错比例明显偏高（改动分段占本段分段的比重很大，从 `align.json` 的 `stats` 能算出来）说明 ASR 质量差，在 `notes` 里提示主 agent。

## Errors

| Code | When |
|---|---|
| `[ALIGN_FAILED]` | 比对脚本失败。 |
| `[RECONCILE_INCOMPLETE]` | 无法为某些分段给出结论。 |

## Observability

记录 `conflict_count`、`typo_count`、`corrected_count`、`degraded_count`、`duration_ms`。
