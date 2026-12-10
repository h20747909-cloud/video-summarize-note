#!/usr/bin/env python3
"""whisper_local.py — 本地 faster-whisper 转写，不调用任何云端 API。

产物与 `scripts/asr_transcribe.mjs` 的约定完全一致：
    {
      "source": "asr",
      "engine": "faster-whisper",
      "model": "large-v3",
      "device": "cuda",
      "compute_type": "float16",
      "audio": "...",
      "offset": 390.0,
      "duration": 420.5,
      "language": "zh",
      "n_speakers": null,
      "segments": [
        { "index": 0, "start": 390.1, "end": 393.4, "speaker": null, "text": "...", "source": "asr" }
      ]
    }

时间戳在写盘前一次性加上 --offset，之后下游不再做偏移换算。

错误约定：一律打印 `[WHISPER_XXX]` + 提示行，退出码非 0。
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import site
import sys
import time


def _find_dll(name: str) -> bool:
    """在 PATH 与 site-packages/nvidia/*/bin 里找 CUDA 运行时 DLL。"""
    target = name.lower()
    dirs = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    try:
        for base in site.getsitepackages() + [site.getusersitepackages()]:
            dirs.append(base)
            dirs.extend(glob.glob(os.path.join(base, "nvidia", "*", "bin")))
            dirs.extend(glob.glob(os.path.join(base, "nvidia", "*", "Library", "bin")))
    except Exception:  # noqa: BLE001
        pass
    for directory in dirs:
        try:
            for entry in os.listdir(directory):
                if entry.lower() == target:
                    return True
        except Exception:  # noqa: BLE001
            continue
    return False


def die(code: str, message: str, hint: str) -> "NoReturn":  # type: ignore[name-defined]
    print(f"[{code}] {message}", file=sys.stderr)
    print(f"下一步：{hint}", file=sys.stderr)
    sys.exit(1)


def load_model(model: str, device: str, compute_type: str, cpu_compute_type: str, model_dir: str | None,
               cpu_threads: int = 0):
    """按 device 解析加载模型。auto 优先 CUDA，CUDA 起不来自动退回 CPU。

    auto 模式会先探一下 cuBLAS 运行时在不在：不在就别去撞 CUDA。
    缺 DLL 的 CUDA 初始化在某些环境下会卡住而不是立刻报错，先探更稳。
    """
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:  # pragma: no cover - 环境问题
        die(
            "WHISPER_MODULE_MISSING",
            f"无法导入 faster_whisper：{exc}",
            "安装本地引擎：pip install faster-whisper（需要 Python 3.9+）",
        )

    download_root = model_dir or os.environ.get("HF_HOME") or None
    tried = []
    candidates = []
    if device in ("auto", "cuda"):
        if sys.platform == "darwin":
            if device == "cuda":
                tried.append("cuda: macOS 不支持 CUDA")
        elif device == "cuda" or _find_dll("cublas64_12.dll"):
            candidates.append(("cuda", compute_type))
        else:
            tried.append(f"cuda/{compute_type}: skipped — cublas64_12.dll 不在 PATH 中")
    if device in ("auto", "cpu"):
        candidates.append(("cpu", cpu_compute_type))
    if device not in ("auto", "cuda", "cpu"):
        die("WHISPER_BAD_DEVICE", f"未知 device：{device}", "device 只能是 auto / cuda / cpu")
    if not candidates:
        die(
            "WHISPER_CUDA_UNAVAILABLE",
            "找不到可用后端：cublas64_12.dll 不在 PATH 中",
            "安装 CUDA 12 运行时：pip install nvidia-cublas-cu12 nvidia-cudnn-cu12 并把 nvidia/*/bin 加进 PATH",
        )

    last_error = None
    for dev, ct in candidates:
        try:
            model_obj = WhisperModel(
                model,
                device=dev,
                compute_type=ct,
                download_root=download_root,
                cpu_threads=cpu_threads if cpu_threads > 0 else 0,
            )
            return model_obj, dev, ct, tried
        except Exception as exc:  # noqa: BLE001
            tried.append(f"{dev}/{ct}: {type(exc).__name__}: {exc}")
            last_error = exc

    raise RuntimeError("; ".join(tried) or str(last_error))




def _try_mlx_whisper(args, audio: str) -> dict | None:
    """在 Apple Silicon macOS 上可选尝试 mlx-whisper；未安装时返回 None 交由 faster-whisper 接管。"""
    if sys.platform != "darwin":
        return None
    try:
        import mlx_whisper  # type: ignore[import-not-found]
    except Exception:
        print("[WHISPER] mlx-whisper 未安装，已平滑回退到 faster-whisper CPU", file=sys.stderr)
        return None

    started = time.time()
    repo = f"mlx-community/whisper-{args.model}-mlx"
    kwargs = {}
    if args.language:
        kwargs["language"] = args.language
    if args.initial_prompt:
        kwargs["initial_prompt"] = args.initial_prompt
    result = mlx_whisper.transcribe(audio, path_or_hf_repo=repo, **kwargs)
    raw_segs = result.get("segments") or []
    offset = float(args.offset)
    segments = []
    for idx, seg in enumerate(raw_segs):
        txt = str(seg.get("text") or "").strip()
        if not txt:
            continue
        segments.append({
            "index": idx,
            "start": round(float(seg.get("start", 0.0)) + offset, 3),
            "end": round(float(seg.get("end", 0.0)) + offset, 3),
            "speaker": None,
            "text": txt,
            "source": "asr",
            "avg_logprob": seg.get("avg_logprob"),
            "no_speech_prob": seg.get("no_speech_prob"),
            "compression_ratio": seg.get("compression_ratio"),
            "temperature": seg.get("temperature", 0.0),
        })
    duration = round(max((s["end"] - offset for s in segments), default=0.0), 3)
    elapsed = round(time.time() - started, 2)
    print(f"[WHISPER] engine=mlx-whisper model={args.model} device=mps elapsed={elapsed}s segments={len(segments)}", file=sys.stderr)
    return {
        "source": "asr",
        "engine": "mlx-whisper",
        "model": args.model,
        "device": "mps",
        "compute_type": "float16",
        "audio": audio,
        "offset": offset,
        "duration": duration,
        "language": result.get("language") or args.language,
        "n_speakers": None,
        "segments": segments,
    }

def main() -> None:
    parser = argparse.ArgumentParser(description="Local faster-whisper transcription")
    parser.add_argument("--audio", required=True, help="待转写的音频路径（建议 16kHz 单声道 wav）")
    parser.add_argument("--out", required=True, help="输出 JSON 路径")
    parser.add_argument("--offset", type=float, default=0.0, help="段起始全局秒，加到所有时间戳上")
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    parser.add_argument("--compute-type", default="float16", help="CUDA 计算精度")
    parser.add_argument("--cpu-compute-type", default="int8", help="CPU 回退计算精度")
    parser.add_argument("--language", default=None, help="语种，如 zh / en；省略则自动识别")
    parser.add_argument("--beam-size", type=int, default=5)
    parser.add_argument("--threads", type=int, default=0, help="CPU 线程数，0 表示由库决定")
    parser.add_argument("--model-dir", default=None, help="模型缓存目录（HF_HOME）")
    parser.add_argument("--initial-prompt", default=None, help="热词/上下文提示，可提升专有名词准确率")
    parser.add_argument("--temperature", type=float, default=0.0, help="解码温度；>0 时引擎会自行做温度回退")
    parser.add_argument("--clip-start", type=float, default=None, help="只转写音频内的这一段（秒，相对音频起点）")
    parser.add_argument("--clip-end", type=float, default=None, help="同上，结束位置")
    parser.add_argument("--no-vad", action="store_true", help="关闭 VAD 静音过滤")
    parser.add_argument("--prefer-mlx", action="store_true", help="macOS Apple Silicon 优先尝试 mlx-whisper Metal 加速")
    args = parser.parse_args()

    audio = os.path.abspath(args.audio)
    if not os.path.isfile(audio):
        die("WHISPER_AUDIO_MISSING", f"音频不存在：{audio}", "确认 --audio 路径，必要时先跑 cut_audio.mjs")

    if args.prefer_mlx and args.clip_start is None and args.clip_end is None:
        mlx_payload = _try_mlx_whisper(args, audio)
        if mlx_payload is not None:
            out_path = os.path.abspath(args.out)
            os.makedirs(os.path.dirname(out_path), exist_ok=True)
            with open(out_path, "w", encoding="utf-8") as fh:
                json.dump(mlx_payload, fh, ensure_ascii=False, indent=2)
                fh.write("\n")
            return

    try:
        model_obj, device, compute_type, tried = load_model(
            args.model, args.device, args.compute_type, args.cpu_compute_type, args.model_dir,
            cpu_threads=args.threads,
        )
    except RuntimeError as exc:
        detail = str(exc)
        if "cublas" in detail.lower() or "cudnn" in detail.lower():
            die(
                "WHISPER_CUDA_UNAVAILABLE",
                f"CUDA 初始化失败：{detail}",
                "装 CUDA 12 运行时：pip install nvidia-cublas-cu12 nvidia-cudnn-cu12，"
                "并把 site-packages 下 nvidia/*/bin 加进 PATH；或直接用 --device cpu 跑",
            )
        die(
            "WHISPER_MODEL_LOAD_FAILED",
            f"模型加载失败：{detail}",
            f"确认模型名可用（{args.model}）；首次使用需要联网下载权重，之后走本地缓存",
        )

    if tried:
        print(f"[WHISPER] CUDA 不可用，已回退到 {device}/{compute_type}", file=sys.stderr)

    started = time.time()
    try:
        # faster-whisper 的 clip_timestamps 默认值是字符串 "0"，**不能显式传 None**
        # （1.2.1 会走 `clip_timestamps[0]` 分支直接抛 TypeError）。
        # 只有真要转写某个区间时才传，用 "start,end" 字符串形式。
        transcribe_kwargs = {}
        if args.clip_start is not None and args.clip_end is not None:
            transcribe_kwargs["clip_timestamps"] = f"{float(args.clip_start)},{float(args.clip_end)}"
        segments_iter, info = model_obj.transcribe(
            audio,
            language=args.language,
            beam_size=args.beam_size,
            vad_filter=not args.no_vad,
            initial_prompt=args.initial_prompt,
            temperature=args.temperature,
            word_timestamps=False,
            **transcribe_kwargs,
        )
        segments = []
        for index, seg in enumerate(segments_iter):
            text = (seg.text or "").strip()
            if not text:
                continue
            segments.append(
                {
                    "index": index,
                    "start": round(float(seg.start) + args.offset, 3),
                    "end": round(float(seg.end) + args.offset, 3),
                    "speaker": None,  # 本地引擎不做说话人分离
                    "text": text,
                    "source": "asr",
                    # 置信度信号：给「低置信片段重转」用（见 references/correction-policy.md）
                    "avg_logprob": round(float(getattr(seg, "avg_logprob", 0.0) or 0.0), 4),
                    "no_speech_prob": round(float(getattr(seg, "no_speech_prob", 0.0) or 0.0), 4),
                    "compression_ratio": round(float(getattr(seg, "compression_ratio", 0.0) or 0.0), 4),
                    "temperature": getattr(seg, "temperature", None),
                }
            )
    except Exception as exc:  # noqa: BLE001
        die(
            "WHISPER_TRANSCRIBE_FAILED",
            f"转写失败：{type(exc).__name__}: {exc}",
            "检查音频是否可读；必要时降低 --beam-size 或改用 --device cpu",
        )

    duration_ms = int((time.time() - started) * 1000)
    payload = {
        "source": "asr",
        "engine": "faster-whisper",
        "model": args.model,
        "device": device,
        "compute_type": compute_type,
        "audio": audio,
        "offset": round(args.offset, 3),
        "duration": round(float(getattr(info, "duration", 0.0) or 0.0), 3),
        "language": getattr(info, "language", None),
        "language_probability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 4),
        "n_speakers": None,
        "duration_ms": duration_ms,
        "segments": segments,
    }

    out = os.path.abspath(args.out)
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    with open(out, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=2)
        handle.write("\n")

    chars = sum(len(s["text"]) for s in segments)
    if not segments:
        print("[WHISPER] WARNING 转写结果为空分段（可能是纯音乐/静音，或音量过低）", file=sys.stderr)
    print(
        f"[WHISPER] segments={len(segments)} chars={chars} device={device} "
        f"compute_type={compute_type} lang={payload['language']} duration_ms={duration_ms} -> {out}"
    )


if __name__ == "__main__":
    main()
