# run_background_job

## Purpose

把「确定性流水线」（下载 → 探测 → 切段 → 切片 → 转写链 → 抽帧 / OCR）整段交给**后台进程**跑完，把「模型写作」留在外面：跑到模型写作边界就停机交接，模型写完再 `resume` 续跑。用于有 turn 超时限制的编排器，以及转写 / 抽帧动辄几十分钟的长视频。

一句话：后台只跑脚本，模型只写内容；两边通过作业目录里的 JSON 文件交接，不占着 turn 等。

## Input

| Field | Required | Description |
|---|---:|---|
| `source` | yes | 本地视频路径或视频链接（`http(s)://`）。 |
| `name` | no | 作业目录名；缺省把 `source` 折成 slug（B 站取 `?v=` 值、YouTube 取 `v=` 参数）。 |
| `profile` | no | 算力预设 `local-lite` / `local-full` / `cloud-server` / `mac-silicon`；缺省用 `active_profile`。 |
| `targets` | no | 交付出口组合，如 `local-markdown,summary-card`；缺省用 `delivery.default_targets`。 |
| `writer_cmd` | no | 写作钩子命令模板（占位符 `{task}` / `{part_id}` / `{prompt_file}` / `{work_dir}` / `{skill_root}`，同时注入 `V2N_JOB_WORK_DIR` / `V2N_JOB_TASK` / `V2N_JOB_PART_ID` / `V2N_JOB_PROMPT_FILE` / `V2N_SKILL_ROOT`）；缺省读 `background.writer_cmd`。都为空时作业停在 `awaiting_model`，等人来写。**空占位符会被 shell 吃掉**（成稿阶段 `part_id` 为空），稳妥写法是给占位符加引号（`"{part_id}"`）或直接读 `V2N_JOB_*` 环境变量。 |
| `work_dir` | no | 显式作业目录；缺省 `<workspace.work_root>/<slug>`（同名已被别的来源占用时自动加 `-2`、`-3`…）。 |

## Output

| Field | Description |
|---|---|
| `job.json` | `<work_dir>/artifacts/job.json` —— 状态机与交接点：`state` / `stage` / `stages_done` / `task_steps` / `handoff` / `error` / `result`。 |
| `handoff` | `{ stage, missing[], prompts[], how_to_resume }` —— 停机交接时告诉模型「缺哪些文件、提示词在哪、怎么续跑」。 |
| `job.log` | `<work_dir>/logs/job.log` —— 每条子命令与阶段的全量日志，每行带 ISO 时间戳。 |
| `result` | 完成后写 `{ notes_md, transcript_md, verify_json, metrics_json, delivery_report }`。 |

## Logic

1. `node scripts/job_runner.mjs start --source <url|path> [--json]` 新建作业并后台拉起（默认 detached；`--foreground` 前台跑）。状态机：`queued → running ⇄ awaiting_model → done / failed`。
2. **预检（后台不提问）**：`onboarding.completed` 必须为 `true`，`workspace.work_root` 必须配置，且 `work_root` 与 `library.root` 必须物理隔离。不满足直接失败并给错误码，不做任何 `ask_user`。
3. **确定性阶段**：`download_media`（仅 URL）→ `probe_media` → `plan_segments` → `cut_audio` → `execution_adapter --supports-subagent false` → 依次执行 `execution_plan.tasks[].commands[]` → 检查每段都有 `part-NN.asr.json` 或 `part-NN.asr.slim.json`。每个阶段完成就往 `stages_done` 记一次时间戳。
4. **断点续跑**：每段命令按 `part_id:step` + 命令文本的 sha1 记账在 `task_steps`，`resume` 时哈希一致且已完成就跳过，不会重转一遍。
5. **交接点 1（分段写作）**：缺 `artifacts/cut/part-NN.transcript.json` 或 `part-NN.summary.json` 时，按 `references/dispatch-template.md` 把该段提示词写到 `artifacts/writing/part-NN.prompt.md`，置 `awaiting_model` 后退出。配了 `writer_cmd` 就自动按段调用它（`{task}=segment`），返回后校验产物是否写齐。
6. **续跑**：模型（或 `writer_cmd`）把产物写进 `artifacts/cut/` 后执行 `node scripts/job_runner.mjs resume <job_dir|job_id>`：`stitch_transcript` → `compose_sections --outline artifacts/sections.json`。
7. **交接点 2（成稿编辑层）**：缺 `artifacts/notes.editorial.json` 时写 `artifacts/writing/editorial.prompt.md`（列出大纲文件与要读的契约）并停机；写完再 `resume` → `merge_notes` → `render_output` → `verify_notes` → `measure_notes` → `deliver_output` → `done`。
8. **校验失败可回退**：`verify_notes` 失败时删掉 `merge_notes` / `render_output` / `verify_notes` 三个 stage 标记，改完 editorial 再 `resume` 只重跑这三步，转写产物不重算。
9. **只跑命令规划路径**：`execution_plan.mode` 为 `subagent` 时直接报 `[JOB_UNSUPPORTED_MODE]`（后台没有子 agent 可派发）。
10. 查进度与日志：`node scripts/job_runner.mjs status [--json]`、`node scripts/job_runner.mjs logs <job_dir|job_id> [--tail N]`。

## Errors

| Code | When |
|---|---|
| `[ONBOARDING_INCOMPLETE]` | 首次初始化对齐还没完成（后台不提问，直接失败）。 |
| `[WORK_ROOT_MISSING]` / `[WORK_INSIDE_LIBRARY]` / `[WORK_EQUALS_LIBRARY]` | 作业目录没配，或与知识库目录不隔离。 |
| `[SOURCE_MISSING]` / `[SOURCE_NOT_FOUND]` / `[DOWNLOAD_FAILED]` | 来源缺失、本地文件不存在或下载失败。 |
| `[PROBE_FAILED]` / `[NO_AUDIO_TRACK]` / `[PLAN_FAILED]` / `[CUT_FAILED]` | 探测或切片阶段失败。 |
| `[EXECUTION_PLAN_FAILED]` / `[JOB_UNSUPPORTED_MODE]` / `[JOB_NO_TASKS]` | 生成执行计划失败，或计划是 `subagent` 模式，或没有可跑的任务。 |
| `[JOB_STEP_FAILED]` / `[JOB_OUTPUT_MISSING]` | 某条命令非零退出，或命令跑完但缺 `part-NN.asr.json`。 |
| `[WRITER_FAILED]` / `[WRITER_INCOMPLETE]` | `writer_cmd` 非零退出，或返回了却没写齐产物。 |
| `[STITCH_FAILED]` / `[COMPOSE_SECTIONS_FAILED]` / `[MERGE_FAILED]` / `[RENDER_FAILED]` / `[MEASURE_FAILED]` / `[DELIVERY_FAILED]` | 对应脚本失败（`verify_notes` 失败另见下条）。 |
| `[VERIFY_FAILED]` | `verify_notes` 报错误级问题；`error.verify_json` 指向 `artifacts/verify.json`，并已回退 merge / render / verify 三步以便改完 editorial 续跑。 |
| `[JOB_RUNNING]` / `[JOB_NOT_FOUND]` / `[WORK_DIR_CONFLICT]` | 作业被另一个进程锁着、找不到作业目录、或同名目录冲突。 |

## Observability

`artifacts/job.json` 的 `state` / `stage` / `stages_done` / `task_steps` / `commands_total` / `commands_skipped` / `error{code,message}`，以及 `logs/job.log` 里每条子命令的命令行、耗时与尾部输出。
