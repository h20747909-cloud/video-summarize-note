# self_check

## Purpose

第一次用这个 skill 时先体检一次环境，**并让使用者确认转写模型**。没通过就不要开跑，否则会在流水线中途才炸。

目标运行环境是 **1 核 / 3GB 内存的小服务器**（不是开发机）。所有默认值都按这个配置来：转写模型 `small`、候选帧缩到 320 宽、场景检测只解关键帧、候选帧上限 36 张、CPU 重活串行。

## Input

| Field | Required | Description |
|---|---:|---|
| `skill_root` | yes | 本 skill 根目录（脚本自己算，不用传）。 |
| `model` | no | 使用者确认后的模型名；确认过就不用传。 |

## Output

| Field | Description |
|---|---|
| `selfcheck` | 状态戳 JSON：`state/selfcheck.json`，含 `device` / `compute_type` / `model` / `model_confirmed` / 各组件版本 / 错误与警告。 |
| `backend` | 这台机器真实可用的转写后端：`cuda` 或 `cpu`，以及对应的 `compute_type`。 |
| `model_confirmation_required` | `true` 表示**还没确认过模型，需要问使用者**。 |
| `model_recommendation` | 按实测资源给出的建议：`recommended` / `reason` / `options[]`（每项带 `fit` 与 `recommended` 标记）。 |

## Logic

1. 执行 `node scripts/self_check.mjs`。
   - 状态戳存在、在 `max_age_days` 内、**且模型已确认** → 脚本自己跳过，直接复用戳里的结论。
   - 需要重跑时加 `--force`。
2. 脚本检查：机器资源（CPU 核数 / 内存）、node / ffmpeg / ffprobe / tesseract（含语言包）/ yt-dlp / python / faster-whisper / ctranslate2。
3. **GPU 检查是真推理，不是查驱动**：加载 smallest 模型 + 转写 1 秒合成音频。
   - `ctranslate2.get_cuda_device_count()` 只能证明驱动看得见卡 —— 缺 `cublas64_12.dll` 时它照样返回 1，但真跑必崩。
   - 缺运行时时会如实判失败并给出修复命令：`pip install nvidia-cublas-cu12 nvidia-cudnn-cu12`，再把 `site-packages` 下 `nvidia/*/bin` 全加进 `PATH`。
4. **模型确认（首次启动必做）**：
   - `model_confirmation_required=true` 时，**必须问使用者**，用 `ask_user` 提问，选项就是 `model_recommendation.options[]` 里的几项，把 `recommended` 那项标为推荐。
   - 用者的选择执行 `node scripts/self_check.mjs --model <名字>` 写回配置（`whisper.model`）并记进状态戳，之后不再问。
   - **不要替使用者拍板**。推荐值只是推荐：1 核 / 3GB 的目标服务器推荐 `small`（已实测可用），别的配置按实测资源给建议，最终由使用者定。
5. 有致命错误（缺 ffmpeg / 缺 faster-whisper / 缺 python）→ **停下来告诉使用者怎么装**，不要硬跑。
6. 只有警告（GPU 不可用、模型没缓存、没装 yt-dlp）→ 继续跑，转写自动退回 CPU（int8）。
7. 告知使用者最终后端、模型与预期速度差异：CPU 转写明显慢于 GPU，长视频请预留时间。

## Errors

| Code | When |
|---|---|
| `[PYTHON_MISSING]` | 找不到 python。 |
| `[FASTER_WHISPER_MISSING]` | 没装 faster-whisper。 |
| `[FFMPEG_MISSING]` / `[FFPROBE_MISSING]` | 缺 ffmpeg 工具链。 |
| `[TESSERACT_MISSING]` | 缺 tesseract（画面 OCR 会失效）。 |
| `[UNKNOWN_MODEL]` | `--model` 传了不在 `whisper.model_options` 里的名字。 |

## Observability

记录 `resources`（核数/内存）、`device`、`compute_type`、`model`、`model_confirmed`、`model_recommendation`、各组件版本、`errors`/`warnings` 数量。

**退出码**：`0` 通过 ｜ `1` 有致命错误 ｜ `2` 环境没问题但**等使用者确认模型**（看 `model_confirmation_required`）。
