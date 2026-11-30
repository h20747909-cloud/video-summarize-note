# transcribe

## Purpose

把本段音频转成带全局时间戳的逐字稿分段。这一步只做机械转写，不做内容判断。

转写走**本地 faster-whisper**，不调用任何云端 API，不需要密钥。

## Input

| Field | Required | Description |
|---|---:|---|
| `audio_file` | yes | 本段 wav 绝对路径。 |
| `segment_start` | yes | 本段起始全局秒，作为时间戳偏移。 |
| `output_path` | yes | `part-NN.asr.json` 绝对路径。 |

## Output

| Field | Description |
|---|---|
| `asr_result` | `part-NN.asr.json`，`segments[]` 的时间戳已是全局时间。 |

## Logic

1. 执行 `node "$SKILL_ROOT/scripts/asr_transcribe.mjs" --audio <audio_file> --offset <segment_start> --out <output_path>`。
2. **不要自己拼请求、不要自己调 python、不要绕开脚本。** 脚本已经封装了：
   - python 解释器解析（`python` → `python3` → `py`）
   - 后端选择：优先 GPU，CUDA 起不来自动退回 CPU（int8）
   - **ASR 串行锁**：同一批分段共用 `artifacts/cut/.asr.lock`，脚本会排队等锁，不会把显存撑爆
   - 时间戳一次性加 `--offset`，之后任何环节都不要再换算
3. **低置信片段二次重转**（这是没有字幕轨时唯一的纠错来源，别跳过）：
   ```bash
   node "$SKILL_ROOT/scripts/flag_low_confidence.mjs" \
     --asr <output_path> --out "$W/artifacts/cut/$P.lowconf.json"
   ```
   - `needs_retry=false` → 直接进下一步。
   - `needs_retry=true` → 跑重转脚本，它自己取低置信片段、合并成重转窗口、带术语表热词与温度回退，再把结果覆盖回原逐字稿：
     ```bash
     node "$SKILL_ROOT/scripts/asr_retry.mjs" \
       --audio "$W/artifacts/cut/$P.wav" --offset {{segment_start}} \
       --asr "$W/artifacts/cut/$P.asr.json" \
       --lowconf "$W/artifacts/cut/$P.lowconf.json" \
       --glossary "{{glossary}}" \
       --out "$W/artifacts/cut/$P.asr.json"
     ```
     重转参数（温度、beam）与术语表热词由脚本自己按配置取，**不用去查配置文件**。
     **不要手工合数组、不要自己换算全局时间与音频内相对时间** —— 脚本保证 `segments` 与原 `asr.json` 一一对应（同 index / 同 start / 同 end），`source` 仍是 `asr`。
     脚本打印 `[ASR_RETRY] ... skipped=flagged_ratio ...` 说明低置信片段占比过高、重转被跳过（多半是音频本身有问题）：在回执 `notes` 里写明，状态按 `degraded` 处理。
     重转最多 1 轮，不要反复重转。重转后仍低置信的片段，在逐字稿里标 `note: "低置信片段"`。
4. 需要指定语种时加 `--language zh`；不需要就省略，模型会自动识别。
5. 脚本失败时读它打印的「下一步」：
   - `WHISPER_PYTHON_MISSING` → 报告给主 agent，不要自己找解释器。
   - `WHISPER_MODULE_MISSING` → 报告给主 agent，需要 `pip install faster-whisper`。
   - `WHISPER_CUDA_UNAVAILABLE` → 多半是缺 `cublas64_12.dll`，脚本会自动退回 CPU，**继续跑**，并在回执 `notes` 里写明「GPU 不可用，已退回 CPU，速度较慢」。
   - `WHISPER_LOCK_TIMEOUT` → 报告给主 agent，可能有别的段卡住了。
6. 转写成功后立刻检查 `segments` 是否为空。空结果同样算失败（脚本会在 stderr 打 `WARNING 转写结果为空分段`）。

## Errors

| Code | When |
|---|---|
| `[ASR_FAILED]` | 本地转写最终失败。 |
| `[ASR_EMPTY]` | 转写结果为空分段。 |

## Observability

记录 `segment_count`、`device`、`compute_type`、`language`、`duration_ms`。
