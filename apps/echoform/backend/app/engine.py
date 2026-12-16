"""Lazy Chatterbox engine loader shared by the worker and system endpoints."""

from __future__ import annotations

import ctypes
import gc
import importlib.util
import inspect
import logging
import os
import random
import sys
import threading
from pathlib import Path
from typing import Any

import numpy as np

from .config import VERSION  # noqa: F401  (kept for package context)

logger = logging.getLogger("echoform.engine")

LANGUAGES: dict[str, str] = {
    "ar": "Arabic",
    "da": "Danish",
    "de": "German",
    "el": "Greek",
    "en": "English",
    "es": "Spanish",
    "fi": "Finnish",
    "fr": "French",
    "he": "Hebrew",
    "hi": "Hindi",
    "it": "Italian",
    "ja": "Japanese",
    "ko": "Korean",
    "ms": "Malay",
    "nl": "Dutch",
    "no": "Norwegian",
    "pl": "Polish",
    "pt": "Portuguese",
    "ru": "Russian",
    "sv": "Swedish",
    "sw": "Swahili",
    "tr": "Turkish",
    "zh": "Chinese",
}

ENGINE_IDS = ("nano", "turbo", "multilingual")

ENGINE_SPECS: dict[str, dict[str, Any]] = {
    "nano": {
        "id": "nano",
        "label": "Chatterbox Nano",
        "short": "Nano",
        "tagline": "Fast on this PC",
        "description": "Small English model built for CPU and modest memory. A good fit for quick drafts and everyday narration.",
        "languages": ["en"],
        "language_label": "English",
        "tags": True,
        "cpu_friendly": True,
        "repo": "ResembleAI/chatterbox-nano",
        "model_file": "t3_nano_v1.safetensors",
        "supports": ["temperature", "top_p", "top_k", "repetition_penalty", "norm_loudness", "seed"],
    },
    "turbo": {
        "id": "turbo",
        "label": "Chatterbox Turbo",
        "short": "Turbo",
        "tagline": "Richer English",
        "description": "Larger English model with natural timing and sound tags. Best with an NVIDIA GPU; slow on CPU.",
        "languages": ["en"],
        "language_label": "English",
        "tags": True,
        "cpu_friendly": False,
        "repo": "ResembleAI/chatterbox-turbo",
        "model_file": "t3_turbo_v1.safetensors",
        "supports": ["temperature", "top_p", "top_k", "repetition_penalty", "norm_loudness", "seed"],
    },
    "multilingual": {
        "id": "multilingual",
        "label": "Chatterbox Multilingual V3",
        "short": "Polyglot",
        "tagline": "23 languages",
        "description": "One cloned voice across 23 languages, with stronger cross-language similarity. Needs more time and memory.",
        "languages": sorted(LANGUAGES.keys()),
        "language_label": "23 languages",
        "tags": False,
        "cpu_friendly": False,
        "repo": "ResembleAI/chatterbox",
        "model_file": "t3_mtl23ls_v3.safetensors",
        "supports": [
            "exaggeration",
            "cfg_weight",
            "temperature",
            "top_p",
            "min_p",
            "repetition_penalty",
            "seed",
        ],
    },
}


class EngineError(Exception):
    def __init__(self, message: str, *, code: str = "engine_error", hint: str = "", detail: str = ""):
        super().__init__(message)
        self.message = message
        self.code = code
        self.hint = hint
        self.detail = detail

    def user_message(self) -> str:
        parts = [self.message]
        if self.hint:
            parts.append(self.hint)
        return " ".join(parts)


def _module_present(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def _hf_cache_roots() -> list[Path]:
    roots: list[Path] = []
    if os.getenv("HF_HUB_CACHE"):
        roots.append(Path(os.environ["HF_HUB_CACHE"]).expanduser())
    if os.getenv("HF_HOME"):
        roots.append(Path(os.environ["HF_HOME"]).expanduser() / "hub")
    roots.append(Path.home() / ".cache" / "huggingface" / "hub")
    return roots


def _model_file_cached(repo: str, filename: str) -> bool:
    folder = "models--" + repo.replace("/", "--")
    for root in _hf_cache_roots():
        snapshots = root / folder / "snapshots"
        try:
            if snapshots.is_dir() and any(snapshots.glob(f"*/{filename}")):
                return True
        except OSError:
            continue
    return False


def _detect_device() -> str:
    requested = os.getenv("ECHOFORM_DEVICE", "auto").strip().lower()
    if requested in ("cpu", "cuda", "mps"):
        return requested
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda"
        if getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
            return "mps"
    except Exception:
        pass
    return "cpu"


def memory_info() -> dict[str, float] | None:
    """Best-effort total and available RAM in GB."""
    try:
        if os.name == "nt":
            class MEMORYSTATUSEX(ctypes.Structure):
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

            status = MEMORYSTATUSEX()
            status.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return {
                    "total_gb": round(status.ullTotalPhys / 1e9, 1),
                    "available_gb": round(status.ullAvailPhys / 1e9, 1),
                }
        elif sys.platform.startswith("linux"):
            values: dict[str, int] = {}
            with open("/proc/meminfo", "r", encoding="utf-8") as handle:
                for line in handle:
                    key, raw = line.split(":", 1)
                    values[key] = int(raw.strip().split()[0])
            return {
                "total_gb": round(values.get("MemTotal", 0) / 1e6, 1),
                "available_gb": round(values.get("MemAvailable", 0) / 1e6, 1),
            }
    except Exception:
        return None
    return None


def set_seed(seed: int) -> None:
    import torch

    random.seed(seed)
    np.random.seed(int(seed) % (2**32))
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def _friendly_load_error(exc: Exception, engine_id: str) -> EngineError:
    label = ENGINE_SPECS[engine_id]["label"]
    lowered = str(exc).lower()
    if "no module named" in lowered:
        missing = str(exc).split("'")[-2] if "'" in str(exc) else "a dependency"
        return EngineError(
            f"Chatterbox is not ready ({missing} is missing).",
            code="missing_dependency",
            hint="Run `bun run setup` in the project folder, then restart the app.",
            detail=str(exc),
        )
    if "pkg_resources" in lowered or "nonetype" in lowered and "callable" in lowered:
        return EngineError(
            "The audio watermark package could not start.",
            code="dependency_conflict",
            hint="Run `bun run setup` to pin setuptools below 82, then restart the app.",
            detail=str(exc),
        )
    if "out of memory" in lowered or "not enough memory" in lowered:
        return EngineError(
            f"Not enough memory to load {label}.",
            code="oom",
            hint="Close other apps, or use Chatterbox Nano on this computer.",
            detail=str(exc),
        )
    if "nano" in lowered and "unexpected keyword" in lowered:
        return EngineError(
            "This Chatterbox install is older and has no Nano model.",
            code="old_install",
            hint="Run `bun run setup` to install the current engine from GitHub.",
            detail=str(exc),
        )
    return EngineError(
        f"Could not load {label}.",
        code="load_failed",
        hint="Check your internet connection for the first model download. Open System for setup help.",
        detail=str(exc),
    )


def _is_oom(exc: Exception) -> bool:
    lowered = str(exc).lower()
    return (
        exc.__class__.__name__ == "OutOfMemoryError"
        or "out of memory" in lowered
        or "not enough memory" in lowered
    )


class EngineManager:
    """Keeps exactly one large model in memory and serializes inference."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._state_lock = threading.Lock()
        self._model: Any = None
        self._engine_id: str | None = None
        self._device = _detect_device()
        self._last_error: str | None = None
        self._preparing: str | None = None
        self._load_hint: str | None = None

    # ----------------------------------------------------------- status

    @property
    def device(self) -> str:
        return self._device

    def installed(self) -> bool:
        return all(_module_present(name) for name in ("torch", "chatterbox", "perth", "librosa"))

    def model_cached(self, engine_id: str) -> bool:
        spec = ENGINE_SPECS[engine_id]
        return _model_file_cached(spec["repo"], spec["model_file"])

    def status(self) -> dict[str, Any]:
        # Only read short state fields. Never wait for inference or model loads.
        with self._state_lock:
            loaded_engine = self._engine_id if self._model is not None else None
            preparing_engine = self._preparing
            last_error = self._last_error
            load_hint = self._load_hint
        return {
            "installed": self.installed(),
            "device": self._device,
            "loaded_engine": loaded_engine,
            "preparing_engine": preparing_engine,
            "last_error": last_error,
            "load_hint": load_hint,
        }

    # ------------------------------------------------------------ loading

    def _unload_locked(self) -> None:
        had_cuda = False
        try:
            import torch

            had_cuda = torch.cuda.is_available()
        except Exception:
            torch = None  # type: ignore[assignment]
        with self._state_lock:
            had_model = self._model is not None
            self._model = None
            self._engine_id = None
        if had_model:
            gc.collect()
        if had_cuda and torch is not None:
            try:
                torch.cuda.empty_cache()
            except Exception:
                pass

    def unload(self) -> None:
        with self._lock:
            self._unload_locked()

    def load(self, engine_id: str) -> Any:
        if engine_id not in ENGINE_SPECS:
            raise EngineError(f"Unknown engine: {engine_id}", code="bad_engine")
        with self._lock:
            with self._state_lock:
                if self._engine_id == engine_id and self._model is not None:
                    return self._model
                self._last_error = None
                self._load_hint = None

            self._unload_locked()
            spec = ENGINE_SPECS[engine_id]
            logger.info("Loading %s on %s", spec["label"], self._device)

            try:
                if not self.installed():
                    raise EngineError(
                        "Chatterbox is not installed on this computer.",
                        code="missing_dependency",
                        hint="Run `bun run setup` in the project folder, then restart the app.",
                    )

                if engine_id == "multilingual":
                    from chatterbox.mtl_tts import ChatterboxMultilingualTTS

                    model = ChatterboxMultilingualTTS.from_pretrained(device=self._device, t3_model="v3")
                else:
                    from chatterbox.tts_turbo import ChatterboxTurboTTS

                    model = ChatterboxTurboTTS.from_pretrained(
                        device=self._device, nano=(engine_id == "nano")
                    )
            except EngineError as exc:
                with self._state_lock:
                    self._last_error = exc.user_message()
                    self._load_hint = "Try `bun run setup` if this keeps happening."
                logger.error("Engine load failed: %s | %s", exc.message, exc.detail)
                raise
            except Exception as exc:
                friendly = _friendly_load_error(exc, engine_id)
                with self._state_lock:
                    self._last_error = friendly.user_message()
                    self._load_hint = "Try `bun run setup` if this keeps happening."
                logger.exception("Engine load failed: %s", exc)
                raise friendly from exc

            with self._state_lock:
                self._model = model
                self._engine_id = engine_id
            logger.info("%s loaded on %s", spec["label"], self._device)
            return model

    def prepare_async(self, engine_id: str) -> None:
        if engine_id not in ENGINE_SPECS:
            raise EngineError(f"Unknown engine: {engine_id}", code="bad_engine")
        # Do not wait on inference here: the load thread waits for the engine lock.
        with self._state_lock:
            if self._engine_id == engine_id and self._model is not None:
                return
            if self._preparing == engine_id:
                return
            if self._preparing is not None:
                busy = ENGINE_SPECS[self._preparing]["label"]
                raise EngineError(
                    f"{busy} is already loading. Wait for it to finish.",
                    code="busy",
                )
            self._preparing = engine_id
            self._last_error = None
            self._load_hint = None
        thread = threading.Thread(
            target=self._prepare_worker,
            args=(engine_id,),
            name=f"echoform-prepare-{engine_id}",
            daemon=True,
        )
        thread.start()

    def _prepare_worker(self, engine_id: str) -> None:
        try:
            self.load(engine_id)
        except EngineError:
            pass
        except Exception:
            logger.exception("Unexpected error while preparing %s", engine_id)
        finally:
            with self._state_lock:
                if self._preparing == engine_id:
                    self._preparing = None

    # ---------------------------------------------------------- inference

    def prepare_conditionals(self, engine_id: str, reference_path: Path, settings: dict[str, Any]) -> None:
        with self._lock:
            model = self._model
            if model is None or self._engine_id != engine_id:
                raise EngineError("The voice engine is not loaded.", code="not_loaded")
            kwargs: dict[str, Any] = {}
            try:
                params = inspect.signature(model.prepare_conditionals).parameters
            except (TypeError, ValueError):
                params = {}
            if "exaggeration" in params:
                kwargs["exaggeration"] = (
                    float(settings.get("exaggeration", 0.5)) if engine_id == "multilingual" else 0.0
                )
            if "norm_loudness" in params:
                kwargs["norm_loudness"] = bool(settings.get("norm_loudness", True))
            try:
                model.prepare_conditionals(str(reference_path), **kwargs)
            except Exception as exc:
                if _is_oom(exc):
                    self._unload_locked()
                    raise EngineError(
                        "Not enough memory to read the voice reference.",
                        code="oom",
                        hint="Close other apps and try again, or use Chatterbox Nano.",
                        detail=str(exc),
                    ) from exc
                raise EngineError(
                    "Could not read the voice reference.",
                    code="reference_failed",
                    hint="Add the voice profile again with a clean 8-12 second clip.",
                    detail=str(exc),
                ) from exc

    def generate_chunk(
        self,
        engine_id: str,
        text: str,
        language: str,
        settings: dict[str, Any],
        seed: int,
    ) -> tuple[np.ndarray, int]:
        with self._lock:
            model = self._model
            if model is None or self._engine_id != engine_id:
                raise EngineError("The voice engine is not loaded.", code="not_loaded")

            set_seed(int(seed))
            desired: dict[str, Any] = {
                "audio_prompt_path": None,
                "temperature": float(settings.get("temperature", 0.8)),
                "repetition_penalty": float(settings.get("repetition_penalty", 1.2)),
                "top_p": float(settings.get("top_p", 0.95)),
            }
            if engine_id == "multilingual":
                desired.update(
                    {
                        "language_id": language,
                        "exaggeration": float(settings.get("exaggeration", 0.5)),
                        "cfg_weight": float(settings.get("cfg_weight", 0.5)),
                        "min_p": float(settings.get("min_p", 0.05)),
                    }
                )
            else:
                desired.update(
                    {
                        "top_k": int(settings.get("top_k", 1000)),
                        "norm_loudness": bool(settings.get("norm_loudness", True)),
                    }
                )

            try:
                params = inspect.signature(model.generate).parameters
                kwargs = {key: value for key, value in desired.items() if key in params}
            except (TypeError, ValueError):
                kwargs = desired

            try:
                wav = model.generate(text, **kwargs)
            except Exception as exc:
                if _is_oom(exc):
                    self._unload_locked()
                    raise EngineError(
                        "Not enough memory to generate this recording.",
                        code="oom",
                        hint="Close other apps and try again, or use a shorter script with Chatterbox Nano.",
                        detail=str(exc),
                    ) from exc
                logger.exception("Generation failed (%s)", engine_id)
                raise EngineError(
                    "The engine could not generate this part.",
                    code="generation_failed",
                    hint="Try again. If it keeps failing, shorten the text or change the seed.",
                    detail=str(exc),
                ) from exc

            try:
                arr = wav.detach().cpu().numpy() if hasattr(wav, "detach") else np.asarray(wav)
                arr = np.asarray(arr, dtype=np.float32).reshape(-1)
            except Exception as exc:
                raise EngineError(
                    "The engine returned audio in an unexpected format.",
                    code="bad_output",
                    detail=str(exc),
                ) from exc

            if arr.size == 0:
                raise EngineError("The engine returned no audio for this part.", code="empty_audio")
            if not np.all(np.isfinite(arr)):
                arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
                if not np.any(arr):
                    raise EngineError("The engine returned silent audio.", code="empty_audio")
            sr = int(getattr(model, "sr", 24000))
            return arr, sr


engine_manager = EngineManager()
