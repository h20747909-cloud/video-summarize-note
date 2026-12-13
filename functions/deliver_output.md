# deliver_output

## Purpose

把校验通过的笔记产物按配置或用户指定的多出口插件化列表（`local-markdown` / `archive-library` / `summary-card` / `feishu-doc`）完成交付，支持仅输出本地 Markdown、生成 IM 精简摘要卡片、归档知识库或按需发布到飞书。

## Input

| Field | Required | Description |
|---|---:|---|
| `work_dir` | yes | 输出根目录（包含 `notes.md` 与 `transcript.md`）。 |
| `targets` | no | 逗号分隔的交付出口列表，默认读 `delivery.default_targets`。 |
| `title` | no | 条目标题。 |
| `source` | no | 视频来源路径或 URL。 |
| `duration` | no | 视频时长。 |
| `library_root` | no | 启用 `archive-library` 时的知识库根目录。 |

## Output

| Field | Description |
|---|---|
| `delivery_report` | `artifacts/delivery_report.json`，记录各出口执行状态与产物路径（如 `notes_md`、`card_md`、`archived_to`）。 |

## Logic

1. 执行统一交付路由脚本：
   ```bash
   node scripts/deliver_output.mjs \
     --work-dir <work_dir> \
     [--targets local-markdown,summary-card,archive-library] \
     [--title "<标题>"] [--source "<来源>"] [--duration "<时长>"] \
     [--root <library_root>] \
     --out <work_dir>/artifacts/delivery_report.json
   ```
2. 各出口行为：
   - `local-markdown`：保留并校验 `notes.md`、`transcript.md`、`assets/`（适配 Obsidian / Logseq）。
   - `summary-card`：生成紧凑 IM 摘要卡片 `summary-card.md` 与 `artifacts/summary-card.json`（适配机器人直接回复）。
   - `archive-library`：若 `library_root` 与 `pipeline-config.json` 的 `library.root` 均未配置，返回 `needs_library_root` 提示先按 `tag_and_archive` 询问用户；已配置则自动分类、归档并刷新 `index.md`。
   - `feishu-doc`：**仅在飞书宿主环境或用户明确要求时启用**，随后按 `functions/publish_to_feishu.md` 调用内置 `scripts/feishu/publish.mjs`（或宿主飞书插件）执行发布；非飞书环境直接跳过，**不要读取 `functions/publish_to_feishu.md`**。

## Errors

| Code | When |
|---|---|
| `[NO_DELIVERY_TARGETS]` | 交付出口列表为空。 |
| `[UNKNOWN_DELIVERY_TARGET]` | 指定了不支持的交付出口名。 |
| `[DELIVERY_INPUT_MISSING]` | `work_dir` 缺少 `notes.md`。 |

## Observability

记录 `targets` 与每个出口的 `status` 及落地路径。
