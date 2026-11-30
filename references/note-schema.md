# Note Schema

`notes.content.json` 的字段定义。模型产出这份 JSON，`scripts/render_output.mjs` 负责把它渲染成 `notes.md`。

## 顶层

| Field | Type | Required | 说明 |
|---|---|---:|---|
| `title` | string | yes | 笔记标题。 |
| `summary` | string | yes | 全局摘要，3–6 句。 |
| `sections` | object[] | yes | 章节数组，至少 1 个。 |
| `glossary` | object[] | no | 术语表。 |
| `open_questions` | string[] | no | 未解问题。 |

## section

| Field | Type | Required | 说明 |
|---|---|---:|---|
| `title` | string | yes | 章节标题，按内容主题命名。 |
| `start` | number | yes | 章节起始全局秒。 |
| `end` | number | yes | 章节结束全局秒。 |
| `points` | object[] | yes | 要点数组，至少 1 条。 |
| `quotes` | object[] | no | 金句。 |
| `images` | object[] | no | 关键画面。 |
| `actions` | string[] | no | 行动项。 |

## point / quote / image

| Field | Type | Required | 说明 |
|---|---|---:|---|
| `text` | string | yes | 正文内容（point 与 quote）。 |
| `t` | number | yes | 全局时间戳（秒）。必须是视频全局时间，不是段内时间。 |
| `speaker` | string | no | 说话人标签，如 `S1`。仅 point 可用。 |
| `file` | string | yes | 仅 image：相对 `work_dir` 的图片路径，如 `assets/f_0003_06m12s.png`。 |
| `caption` | string | yes | 仅 image：画面说明，一句话。 |

## 约束

- 金句的 `text` 必须能在逐字稿中逐字找到（标点与空格差异不算），否则 `verify_notes.mjs` 报 `QUOTE_NOT_IN_TRANSCRIPT`。
- 所有 `t` 必须落在 `[0, duration]` 内。
- 图片文件必须真实存在，`file` 用相对 `work_dir` 的路径。
- 章节按主题划分，不要按时间等分；`start`/`end` 覆盖该章内容的实际时间范围。
- 图片数量按视频时长折算：用 `node scripts/selection_budget.mjs --duration <总时长秒> --segments <段数>` 算目标张数；没有信息量的画面不要放。

## 渲染结果

`render_output.mjs` 输出 `notes.md`，结构固定为：

```
# 标题
- 来源 / 时长 / 生成时间

## 摘要

## 1. 章节名 `00:00–12:34`
- `00:12` 要点内容
**金句**
> 原文 `00:30`
![说明](assets/x.png)
*图 1（12:34）— 说明*
**行动项**
- [ ] 动作

## 术语表
```
