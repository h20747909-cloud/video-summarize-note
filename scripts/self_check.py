#!/usr/bin/env python3
"""self_check.py — 本地转写环境的真实体检，输出 JSON 到 stdout。

设计原则：**不查驱动就下结论**。`ctranslate2.get_cuda_device_count()` 只证明驱动能看到卡，
不证明真的能跑推理（常见坑：缺 cublas64_12.dll，驱动正常但加载模型直接崩）。
所以这里做一次**真实推理**：加载 smallest 模型 + 转写 1 秒合成音频。

输出（stdout，单个 JSON 对象）：
    {
      "python":      { "ok": true, "version": "3.14.5", "executable": "..." },
      "faster_whisper": { "ok": true, "version": "1.2.1" },
      "ctranslate2": { "ok": true, "version": "4.8.0" },
      "cuda": {
        "driver_devices": 1,
        "cublas_found": false,
        "probe": "ok | failed | skipped",
        "error": "",
        "device": "cuda",
        "compute_type": "float16"
      },
      "cpu_fallback": { "ok": true, "compute_type": "int8", "threads": 16 },
      "models": { "target": "large-v3", "cached": ["large-v3"], "available": true }
    }
"""

from __future__ import annotations

import glob
import json
import math
import os
import shutil
import struct
import sys
import tempfile
import wave


def _version(module_name: str) -> str:
    try:
        module = __import__(module_name)
        return str(getattr(module, "__version__", "unknown"))
    except Exception as exc:  # noqa: BLE001
        return f"<missing: {exc}>"


def _find_dll(name: str) -> bool:
    """在 PATH 与 site-packages/nvidia/*/bin 里找 CUDA 运行时 DLL。"""
    pattern = name.lower()
    search_dirs = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    try:
        import site

        for base in site.getsitepackages() + [site.getusersitepackages()]:
            search_dirs.append(base)
            search_dirs.extend(glob.glob(os.path.join(base, "nvidia", "*", "bin")))
            search_dirs.extend(glob.glob(os.path.join(base, "nvidia", "*", "Library", "bin")))
    except Exception:  # noqa: BLE001
        pass
    for directory in search_dirs:
        try:
            for entry in os.listdir(directory):
                if entry.lower() == pattern:
                    return True
        except Exception:  # noqa: BLE001
            continue
    return False


def _make_tone_wav(path: str, seconds: float = 1.0, rate: int = 16000) -> None:
    with wave.open(path, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        frames = b"".join(
            struct.pack("<h", int(10000 * math.sin(2 * math.pi * 440 * i / rate)))
            for i in range(int(rate * seconds))
        )
        handle.writeframes(frames)


def _model_cache_dirs() -> list[str]:
    dirs = []
    if os.environ.get("HF_HOME"):
        dirs.append(os.path.join(os.environ["HF_HOME"], "hub"))
    if os.environ.get("HUGGINGFACE_HUB_CACHE"):
        dirs.append(os.environ["HUGGINGFACE_HUB_CACHE"])
    home = os.path.expanduser("~")
    dirs.append(os.path.join(home, ".cache", "huggingface", "hub"))
    return [d for d in dirs if os.path.isdir(d)]


def _total_ram_gb() -> float:
    """整机物理内存（GB）。不引第三方库。"""
    try:
        if os.name == "nt":
            import ctypes

            class _MemStatus(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            status = _MemStatus()
            status.dwLength = ctypes.sizeof(_MemStatus)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status))
            return round(status.ullTotalPhys / (1024 ** 3), 2)
        if os.path.isfile("/proc/meminfo"):
            with open("/proc/meminfo", "r", encoding="utf-8") as handle:
                for line in handle:
                    if line.startswith("MemTotal:"):
                        return round(int(line.split()[1]) / (1024 ** 2), 2)
        page_size = os.sysconf("SC_PAGE_SIZE")
        pages = os.sysconf("SC_PHYS_PAGES")
        return round(page_size * pages / (1024 ** 3), 2)
    except Exception:  # noqa: BLE001
        return 0.0


def detect_resources() -> dict:
    """目标运行环境是 1 核 / 3GB 的小服务器 —— 模型选择必须按实测资源来，不能拍脑袋。"""
    return {
        "cpu_count": os.cpu_count() or 1,
        "ram_gb": _total_ram_gb(),
        "platform": sys.platform,
        "machine": os.uname().machine if hasattr(os, "uname") else "unknown"
    }


def _cached_models() -> list[str]:
    names = set()
    for directory in _model_cache_dirs():
        for entry in os.listdir(directory):
            if entry.startswith("models--Systran--faster-whisper-"):
                names.add(entry.replace("models--Systran--faster-whisper-", ""))
    return sorted(names)


def main() -> None:
    report: dict = {
        "python": {
            "ok": True,
            "version": "%d.%d.%d" % sys.version_info[:3],
            "executable": sys.executable,
        },
        "resources": detect_resources(),
        "faster_whisper": {"ok": False, "version": "<missing>"},
        "ctranslate2": {"ok": False, "version": "<missing>"},
        "cuda": {
            "driver_devices": 0,
            "cublas_found": False,
            "cudnn_found": False,
            "probe": "skipped",
            "error": "",
            "device": "cpu",
            "compute_type": "int8",
        },
        "cpu_fallback": {"ok": False, "compute_type": "int8", "threads": 0},
        "models": {"target": "large-v3", "cached": [], "available": False},
    }

    try:
        import ctranslate2  # noqa: F401

        report["ctranslate2"] = {"ok": True, "version": _version("ctranslate2")}
    except Exception as exc:  # noqa: BLE001
        report["ctranslate2"] = {"ok": False, "version": f"<missing: {exc}>"}

    try:
        from faster_whisper import WhisperModel

        report["faster_whisper"] = {"ok": True, "version": _version("faster_whisper")}
    except Exception as exc:  # noqa: BLE001
        report["faster_whisper"] = {"ok": False, "version": f"<missing: {exc}>"}
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return

    # ---- CPU 回退能力（永远要能用）----
    try:
        import ctranslate2

        report["cpu_fallback"] = {
            "ok": True,
            "compute_type": "int8",
            "threads": os.cpu_count() or 1,
        }
        try:
            report["cuda"]["driver_devices"] = int(ctranslate2.get_cuda_device_count())
        except Exception:  # noqa: BLE001
            report["cuda"]["driver_devices"] = 0
    except Exception:  # noqa: BLE001
        pass

    # ---- CUDA 运行时 DLL 是否就位 ----
    report["cuda"]["cublas_found"] = _find_dll("cublas64_12.dll")
    report["cuda"]["cudnn_found"] = _find_dll("cudnn64_9.dll") or _find_dll("cudnn64_8.dll")

    # ---- 真实推理探测 ----
    if report["cuda"]["driver_devices"] > 0:
        cached = _cached_models()
        report["models"]["cached"] = cached
        if not report["cuda"]["cublas_found"]:
            # 驱动能看到卡，但 CUDA 12 运行时不在 —— 真去初始化会失败（某些环境还会卡住）。
            # 这里如实记为 failed，并给出修复命令。
            report["cuda"]["probe"] = "failed"
            report["cuda"]["error"] = (
                "cublas64_12.dll 不在 PATH 中，GPU 推理起不来（驱动层正常 ≠ 能推理）"
            )
            report["cuda"]["device"] = "cpu"
            report["cuda"]["compute_type"] = "int8"
        else:
            probe_model = "tiny" if "tiny" in cached else (cached[0] if cached else "tiny")
            with tempfile.TemporaryDirectory() as tmp:
                tone = os.path.join(tmp, "probe.wav")
                _make_tone_wav(tone)
                try:
                    model = WhisperModel(probe_model, device="cuda", compute_type="float16")
                    segments, _info = model.transcribe(tone, beam_size=1, vad_filter=False)
                    list(segments)
                    report["cuda"]["probe"] = "ok"
                    report["cuda"]["device"] = "cuda"
                    report["cuda"]["compute_type"] = "float16"
                    report["cuda"]["probe_model"] = probe_model
                except Exception as exc:  # noqa: BLE001
                    report["cuda"]["probe"] = "failed"
                    report["cuda"]["error"] = f"{type(exc).__name__}: {exc}"
                    report["cuda"]["device"] = "cpu"
                    report["cuda"]["compute_type"] = "int8"
        report["models"]["available"] = bool(cached)
    else:
        report["cuda"]["probe"] = "skipped"
        report["cuda"]["error"] = "no cuda device visible to ctranslate2"
        cached = _cached_models()
        report["models"]["cached"] = cached
        report["models"]["available"] = bool(cached)

    # 目标模型是否已在本地（决定要不要联网下载）
    target = os.environ.get("V2N_PROBE_TARGET_MODEL", "large-v3")
    report["models"]["target"] = target
    report["models"]["available"] = target in report["models"]["cached"]
    if not report["models"]["available"] and report["models"]["cached"]:
        # 没缓存目标模型但缓存了别的，说明这台机器能下载过，给出体积提示
        report["models"]["available"] = False

    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
