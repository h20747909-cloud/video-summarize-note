# self_check

## Purpose

第一次使用本 skill 时必须先过一次「环境体检 + 初始化对齐（Onboarding Gate）」，确认依赖、算力、目录分离、登录态与交付方式全部就绪并写回 `references/pipeline-config.json` 后，才允许进入后续流水线。

目标运行环境默认是 1 核 / 3GB 内存的小服务器（不是开发机）：默认转写模型 `small`、候选帧缩到 `320` 宽、场景检测只解关键帧、候选帧上限 `36` 张、CPU 重活串行。

## Input

| Field | Required | Description |
|---|---|---|
| `skill_root` | yes | 技能根目录（脚本自己算）。 |
| `model` | `--complete-onboarding` 时必填 | 使用者确认后的转写模型名。 |
| `profile` | `--complete-onboarding` 时必填 | 算力预设：`local-full` / `cloud-server` / `local-lite` / `mac-silicon`。 |
| `work_root` | `--complete-onboarding` 时必填 | 临时工作区根目录（须与 `library.root` 分离）。 |
| `library_root` | `--complete-onboarding` 时必填 | 知识库归档根目录。 |
| `cookies_file` | `--complete-onboarding` 时必填 | B 站/YouTube 登录态 `cookies.txt` 路径，或传 `none` 显式跳过。 |
| `targets` | `--complete-onboarding` 时必填 | 默认交付出口，逗号分隔（如 `local-markdown,archive-library,summary-card`）；必须在 `delivery.supported_targets` 内。 |
| `feishu_adapter` | no | 飞书适配器：`lark-cli` 或 `host-plugin`。 |
| `feishu_folder` | no | 飞书目标归档目录名称或 token。 |

## Output

| Field | Description |
|---|---|
| `selfcheck` | 状态戳 JSON `state/selfcheck.json`，含 `device` / `compute_type` / `model` / `model_confirmed` / `onboarding_completed` / 各组件版本 / 错误与警告。 |
| `backend` | 真实可用的转写后端（`cuda` 或 `cpu`）及 `compute_type`。 |
| `model_confirmation_required` | `true` 表示还没确认过模型，需要问使用者。 |
| `onboarding_required` | `true` 表示首次初始化对齐尚未完成，必须先通过 `ask_user` 对齐缺失项并落盘。 |
| `onboarding_status` | 含 `completed` 与 `missing_items[]`（列出所有待对齐字段与推荐默认值）。 |
| `model_recommendation` | 按实测资源给出的建议：`recommended` / `reason` / `options[]`。 |

## Logic

1. 执行 `node scripts/self_check.mjs`。
   - 状态戳存在、在 `max_age_days` 内、**上一次体检 `ok=true`**、模型已确认且 `onboarding.completed=true` → 跳过复用。失败过的体检不会被缓存成「已通过」，下次仍会重跑。
   - 想要强制重跑加 `--force`。
2. 检查范围：
   - 基础工具与版本：`node`（>=20）、`ffmpeg`、`ffprobe`、`tesseract`（含 `chi_sim` / `eng` 语言包）、`yt-dlp`、`python`、`faster-whisper`（推荐锁定 `1.2.1` + `av==13.1.0`）、`ctranslate2`。
   - GPU 检查是真推理：加载最小模型并转写 1 秒合成音频；缺 CUDA 运行时时给出 `pip install nvidia-cublas-cu12 nvidia-cudnn-cu12` 修复提示并退回 CPU（`int8`）。
   - 路径与登录态检查：校验 `workspace.work_root` 与 `library.root` 的读写权限及隔离性 —— `work_root` 严禁设在 `library.root` 内部或与之相同，违反是**错误级**（退出码 1），且 `--complete-onboarding` 写回配置前也会被拦下、不落盘；以及 `download.cookies_file` 是否存在且可读。
3. **首次初始化对齐（Onboarding Gate，退出码 2 时必做）**：
   - 当 `onboarding_required=true` 或 `model_confirmation_required=true` 时，**禁止继续跑 Step 1**，必须用 `ask_user` 一次性向使用者对齐以下 6 项契约：
     1. **算力预设与宿主运行边界（`active_profile`）**：确认 `local-full` / `cloud-server` / `local-lite` / `mac-silicon`；若宿主为 OpenClaw 等有 Turn 超时限制的环境，明确重型转写/抽帧任务必须走后台异步任务，严禁塞进 ≤3 分钟的心跳 turn。
     2. **双路径分离约定（`workspace.work_root` 与 `library.root`）**：同时确认临时工作区（推荐 `~/videos`，存放源码、音频切片与日志）和知识库归档根目录（推荐 `~/Documents/视频笔记库`），确保两者物理隔离。
     3. **转写模型（`whisper.model`）**：展示 `model_recommendation.options[]` 让使用者确认。
     4. **B 站 / YouTube 登录态（`download.cookies_file`）**：询问是否提供 `cookies.txt` 路径；不提供则明确告知将按 720P + `asr_only` 单路模式运行，并以 `--cookies-file none` 显式确认。
     5. **默认交付出口与飞书适配器（`delivery.default_targets` / `delivery.feishu`）**：确认是否默认生成 `summary-card` 或发布 `feishu-doc`；若启用飞书，提前确认使用仓库自带 `lark-cli` 还是宿主插件（如 OpenClaw 的 `feishu_doc` / `feishu_drive`），并指定目标飞书目录。
     6. **分类体系确认（`references/taxonomy.json`）**：告知默认分类目录与归档层级 `<library_root>/<分类>/<视频名>/`，确认是否按默认开跑。
   - 收集到使用者回答后，执行一条命令一次性持久化并标记完成。**`--complete-onboarding` 必须一次给齐 6 个参数**（`--model` / `--profile` / `--work-root` / `--library-root` / `--cookies-file`（可为 `none`）/ `--targets`），缺任一报 `[ONBOARDING_INCOMPLETE]` 并在写配置前中止；`--targets` 不在 `delivery.supported_targets` 内报 `[UNKNOWN_DELIVERY_TARGET]`；`--targets` 含 `feishu-doc` 时同步把 `delivery.feishu.enabled` 置为 `true`，否则置为 `false`：
     ```bash
     node scripts/self_check.mjs \
       --model <模型名> \
       --profile <预设名> \
       --work-root <工作区根目录> \
       --library-root <知识库根目录> \
       --cookies-file <cookies路径或none> \
       --targets <交付出口列表> \
       [--feishu-adapter <lark-cli|host-plugin> --feishu-folder <目录名或token>] \
       --complete-onboarding
     ```
4. 致命错误（缺 `ffmpeg` / `ffprobe` / `faster-whisper` / `python`）→ 停下来告知安装方式（建议固定 `pip install faster-whisper==1.2.1 av==13.1.0 yt-dlp`）；仅警告（GPU 不可用、模型未缓存、未装 `yt-dlp`）→ 继续跑。

## Errors

| Code | When |
|---|---|
| `[PYTHON_MISSING]` | 找不到 python 解释器。 |
| `[FASTER_WHISPER_MISSING]` | 缺 faster-whisper。 |
| `[FFMPEG_MISSING]` / `[FFPROBE_MISSING]` | 缺 ffmpeg / ffprobe。 |
| `[TESSERACT_MISSING]` | 缺 tesseract 或语言包（`chi_sim` / `eng`）。 |
| `[UNKNOWN_MODEL]` / `[UNKNOWN_PROFILE]` | 传入的模型名或 Profile 不在配置可选列表中。 |
| `[WORK_INSIDE_LIBRARY]` / `[WORK_EQUALS_LIBRARY]` | `workspace.work_root` 放在了 `library.root` 内部或与之一致。 |
| `[COOKIES_FILE_MISSING]` | 配置了 `download.cookies_file` 但文件不存在或不可读。 |
| `[ONBOARDING_INCOMPLETE]` | `--complete-onboarding` 时 6 项对齐参数未给齐。 |
| `[UNKNOWN_DELIVERY_TARGET]` | `--targets` 里出现 `delivery.supported_targets` 之外的名字。 |

退出码：`0` 通过 ｜ `1` 有致命错误 ｜ `2` 环境没问题但等使用者完成首次初始化对齐。

## Observability

记录：`device`、`compute_type`、`model`、`model_confirmed`、`onboarding_completed`、`work_root`、`library_root`、`cookies_file`、组件版本、资源探测结果与错误/警告清单。
