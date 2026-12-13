# reconcile

## Purpose

把 ASR 结果与内嵌字幕轨比对，判定每个可疑片段谁错，**仅输出增量纠错 Patch**，再由脚本合并产出定稿逐字稿 `part-NN.transcript.json`。

## Input

| Field | Required | Description |
|---|---:|---|
| `asr_result` | yes | 优先读 `part-NN.asr.txt`（紧凑纯文本行视图 `index\|start-end\|text`，比 JSON 省约 40–50% token）；仅需结构化字段时读 `part-NN.asr.slim.json`。 |
| `asr_metrics` | no | `part-NN.asr.metrics.json` —— 置信度指标，**只在你要判断某段是否可疑时才读**；纠错本身用不到。 |
| `align_result` | yes | `part-NN.align.json`；无字幕轨时为 null。 |
| `correction_policy` | yes | 纠错策略路径（通用纪律），始终读。 |
| `dual_path_policy` | yes | 双路比对策略路径；**仅当有字幕轨时才读**。 |
| `glossary` | yes | 术语表路径。 |

## Output

| Field | Description |
|---|---|
| `patch_json` | `part-NN.patch.json`（只包含需要修改的分段 `{ "default_source": "asr", "patches": [{ "index", "text", "source", "note" }] }`）。 |
| `transcript_json` | 由 `scripts/apply_transcript_patch.mjs` 合并生成的 `part-NN.transcript.json`。 |

## Logic

1. 始终 Read `{{correction_policy}}`（通用纠错纪律）与 `{{glossary}}`；**仅当 `subtitle_track` 非 null 时**，先 Read `{{dual_path_policy}}`（比对方法、冲突块字段、判定顺序）。**策略文件是判据来源，不要凭直觉另立规则。**
2. 无字幕轨时：跳过比对，直接按主题线索检查 `part-NN.asr.txt`，仅把需要改动的行写入 `part-NN.patch.json`（`source: "corrected"`），未改动的行由脚本保留并标为 `default_source: "asr"`。
3. 有字幕轨时：Read `align.json` 的 `conflicts` 数组，**按 `{{dual_path_policy}}` 的判定顺序逐条处理**：
   - `severity=typo` 的先处理 —— 通常是错别字，直接对照 `asr_block_text` 与 `subtitle_block_text`。
   - `severity=content` 的再看 —— 结合 `context_before` / `context_after` 判断这句在讲什么。
   - 三种 `kind`（`mismatch` / `asr_only` / `sub_only`）都要看，不要只处理 `mismatch`。
4. 判定时的主题线索按可信度取：标题 → 术语表 → 章节名 → 画面 OCR 文本 → 逐字稿高频实体。
5. 判不了的时候：采用 ASR 版本（时间戳更可靠），`source: corrected`，`note` 写明两种写法。
6. 只改错别字、同音字、专有名词写法、断句标点。**不改说话人归属、不删内容、不翻译、不润色成书面语。**
7. **增量 Patch 落盘（严禁把几百句逐字稿全文重写输出）**：
   - 只把需要改动的分段写入 `part-NN.patch.json`，然后执行：
     ```bash
     node "$SKILL_ROOT/scripts/apply_transcript_patch.mjs" \
       --asr "$W/artifacts/cut/$P.asr.json" \
       --patch "$W/artifacts/cut/$P.patch.json" \
       --out "$W/artifacts/cut/$P.transcript.json"
     ```
   - 脚本会自动保证 `index` / `start` / `end` 与 `asr.json` 严格一一对应。
   - **不要去读完整的 `part-NN.asr.json`**。
8. 纠错比例明显偏高（改动分段占本段分段的比重很大，从 `align.json` 的 `stats` 能算出来）说明 ASR 质量差，在 `notes` 里提示主 agent。

## Errors

| Code | When |
|---|---|
| `[ALIGN_FAILED]` | 比对脚本失败。 |
| `[RECONCILE_INCOMPLETE]` | 无法为某些分段给出结论。 |

## Observability

记录 `conflict_count`、`typo_count`、`corrected_count`、`degraded_count`、`duration_ms`。
