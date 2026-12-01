# Note Schema

`notes.content.json` 的字段定义。模型产出这份 JSON，`scripts/render_output.mjs` 负责把它渲染成 `notes.md`（总结稿）。

**结构参考成稿**：一级章节用中文数字编号（`## 一、`），二级用父章节序号（`### 1.1`），三级 `#### 3.4.1`；正文由「段落 / 表格 / 列表 / 引用 / 图片 / 行动项」这些块按顺序组成；结尾可以跟「关键人物/事件速查表」「视频核心论点」两个附录。

**时间戳约定**：所有 `t` 一律是**视频全局秒**，与逐字稿同一条时间轴。

## 顶层

| Field | Type | Required | 说明 |
|---|---|---:|---|
| `title` | string | yes | 笔记标题。 |
| `summary` | string | yes | 全篇导语，3–6 句。 |
| `chapters` | object[] | yes | 一级章节数组，至少 1 个。 |
| `appendices` | object[] | no | 尾部附录（速查表、核心论点等）。 |
| `glossary` | object[] | no | 术语表。 |
| `open_questions` | string[] | no | 未解问题。 |

## chapter（一级，`## 一、`）

| Field | Type | Required | 说明 |
|---|---|---:|---|
| `id` | string | yes | 章节标识，如 `ch-01`。 |
| `title` | string | yes | 章节标题，按内容主题命名。 |
| `lead` | string | no | 章节导语段，1–2 句。 |
| `sections` | object[] | yes | 该章包含的二级小节（`### 1.1`）。 |

## section（二级，`### 1.1`）

| Field | Type | Required | 说明 |
|---|---|---:|---|
| `id` | string | yes | 小节标识，如 `sec-03`。 |
| `title` | string | yes | 小节标题。 |
| `start` | number | yes | 小节起始全局秒。 |
| `end` | number | yes | 小节结束全局秒。 |
| `blocks` | object[] | yes | 正文块数组，按顺序渲染，至少 1 个。 |
| `details` | object[] | no | 执行细节（命令名、文件名、具体数字）。**不渲染**，只用于校验与度量。 |
| `actions` | string[] | no | 行动项清单。 |

## block（正文块）

| `type` | 额外字段 | 渲染成 |
|---|---|---|
| `paragraph` | `text`、`t` | 一段正文，段首带 `〔mm:ss〕`。 |
| `table` | `caption?`、`headers[]`、`rows[][]`、`t` | Markdown 表格。 |
| `list` | `items[]`（每项 `{text, t?}`）、`ordered`、`t` | 无序列表；`ordered: true` 则有序列表。 |
| `quote` | `text`、`t` | 引用块（`>`）。 |
| `image` | `file`、`caption`、`t` | 图片 + 图注。 |

所有块都应有 `t`（全局秒），渲染时显示为 `〔mm:ss〕`，用于回溯到原视频那一秒。

## appendix（尾部附录）

| Field | Type | Required | 说明 |
|---|---|---:|---|
| `id` | string | yes | 附录标识，如 `ap-01`。 |
| `title` | string | yes | 附录标题。 |
| `type` | string | yes | `table` 或 `list`。 |
| `headers` | string[] | `table` 时必填 | 表头。 |
| `rows` | string[][] | `table` 时必填 | 表体，每行列数与表头一致。 |
| `items` | string[] | `list` 时必填 | 列表项。 |

## 约束

- 金句（`quote` 块）的 `text` 必须能在逐字稿中逐字找到（标点与空格差异不算），否则 `verify_notes.mjs` 报 `QUOTE_NOT_IN_TRANSCRIPT`。
- 所有 `t` 必须落在 `[0, duration]` 内。
- 图片文件必须真实存在，`file` 用相对 `work_dir` 的路径。
- 表格每行的列数必须与表头一致，否则报 `TABLE_ROW_MISMATCH`。
- 章节按主题划分，不要按时间等分；`start`/`end` 覆盖该节内容的实际时间范围。
- 表格里的数字必须来自逐字稿，不要为了表格好看而编。
- 图片数量按视频时长折算：用 `node scripts/selection_budget.mjs --duration <总时长秒> --segments <段数>` 算目标张数；没有信息量的画面不要放。

## 渲染结果

`render_output.mjs` 输出 `notes.md`，结构固定为：

```
# 标题
- 来源 / 时长 / 生成时间

## 摘要

***

## 一、章节名

章节导语段

### 1.1 小节名

〔00:12〕正文段落。

| 表头 | 表头 |
|---|---|
| 值 | 值 |

- 列表项
- 列表项

> 引用原文〔00:30〕

![说明](assets/x.png)
*图 1（12:34）— 说明*

### 1.2 下一小节

***

## 附：关键人物/事件速查表

| 时间 | 人物/事件 | 意义 |

## 附：视频核心论点（可摘录）

1. 论点

## 术语表
```

## 旧格式（v1）兼容

老版本产物的 `notes.content.json` 用的是平铺结构：`sections[]`，每个 section 直接带 `points[]` / `quotes[]` / `images[]` / `actions[]`。

- `verify_notes.mjs` / `measure_notes.mjs` 仍能读这种格式（校验、度量按老结构走）。
- 新跑的视频一律写 v2 结构；老归档不需要回填。
