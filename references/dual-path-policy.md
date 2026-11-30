# Dual Path Policy

双路比对的专属流程：ASR 与内嵌字幕轨怎么比对、冲突块有哪些字段、判定顺序是什么。

**仅当有内嵌字幕轨（`subtitle_track` 非 null）时才需要读这份文件。** 没有字幕轨的视频只有 ASR 一路，直接按 `references/correction-policy.md` 的通用纪律纠错，不用读这里。

## 前提：有字幕也必须跑 ASR

字幕轨与 ASR 是两条独立来源，**两条都要跑**。理由：字幕轨常有错别字、断句错、人名写法不统一；ASR 会有同音字错误、漏词。两条都不完美，比对才能定位可疑点。

- 有内嵌字幕轨：`subtitle_track` 指向 `artifacts/cut/subtitle_track_N.json`，取本段切片。

## 比对是怎么做的

`align_transcripts.mjs` 做**字符级差分**，不是按时间硬配对：

1. 两侧各自拼成一条规范化长文本，保留「字符位置 → 分段序号」映射
2. 对两条长文本做差分（公共前后缀裁剪 + LCS）
3. 连续的非相等片段聚成**冲突块**，每块回溯到具体分段

这样 ASR 切成 5 个短句、字幕是 1 个长句时也能正确对齐 —— 真实语音下按时间 1:1 配对会得到 similarity 0.13 的假冲突。

## 冲突块字段

| Field | 说明 |
|---|---|
| `kind` | `mismatch` / `asr_only` / `sub_only`，见下表。 |
| `severity` | `typo`（两侧都 ≤6 字，多半是错别字/同音字）/ `content`（差异较大）。**优先复核 `typo`。** |
| `asr_block_text` / `subtitle_block_text` | 冲突处的原始片段（不含上下文），最该看的字段。 |
| `asr_text` / `subtitle_text` | 受影响的整段文本（可能比 block 长）。 |
| `context_before` / `context_after` | 冲突前后的上下文，用来判断这句在讲什么。 |
| `asr_segments` / `subtitle_segments` | 涉及的分段（含时间戳），用来定位要改的 ASR 分段。 |
| `similarity` / `block_similarity` | 段级 / 块级相似度。 |

## 判定顺序

| 冲突类型 | 含义 | 处理 |
|---|---|---|
| `mismatch` | 两侧都有内容但不一致 | 判定谁错，改掉 |
| `asr_only` | 字幕缺这段内容 | 多半是字幕漏了，采用 ASR |
| `sub_only` | ASR 没识别到这段 | 多半是 ASR 漏了，采用字幕 |

**三种都要复核**，不要只看 `mismatch`。

具体步骤：

1. **先看 `severity=typo` 的块** —— 通常就是错别字，直接对照 `asr_block_text` 与 `subtitle_block_text`。
2. 再看 `severity=content` 的块 —— 可能是整段内容不一致，需要结合上下文判断。
3. 判定依据按可信度排序：
   - `glossary` 术语表里的写法优先
   - 标题、简介、章节名
   - 画面 OCR 文本（幻灯片标题、代码标识符、图表标签）
   - 逐字稿中的高频实体
4. 判不了的时候：采用 ASR 版本（时间戳更可靠），`source: corrected`，`note` 写明两种写法。
5. 没冲突的分段：`source: merged`（两路一致）。只有一路时：`asr` 或 `subtitle`。
