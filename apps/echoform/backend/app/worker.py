"""Single-worker job queue for background speech generation."""

from __future__ import annotations

import json
import logging
import queue
import shutil
import threading
import time
import traceback
from typing import Any

import numpy as np

from . import audio, db
from .chunking import split_text, strip_event_tags
from .config import DATA_DIR, GENERATIONS_DIR, MAX_CHUNK_CHARS
from .engine import ENGINE_SPECS, EngineError, engine_manager

logger = logging.getLogger("echoform.worker")

_CANCEL_LOCK = threading.Lock()
_CANCEL_EVENTS: dict[str, threading.Event] = {}


class JobCancelled(Exception):
    pass


class JobProblem(Exception):
    """A clear, user-facing job error."""


def request_cancel(job_id: str) -> None:
    with _CANCEL_LOCK:
        event = _CANCEL_EVENTS.setdefault(job_id, threading.Event())
        event.set()


def _cancel_requested(job_id: str) -> bool:
    with _CANCEL_LOCK:
        event = _CANCEL_EVENTS.get(job_id)
    return bool(event is not None and event.is_set())


def _clear_cancel(job_id: str) -> None:
    with _CANCEL_LOCK:
        _CANCEL_EVENTS.pop(job_id, None)


def _check_cancel(job_id: str) -> None:
    if _cancel_requested(job_id):
        raise JobCancelled()


def _db_cancelled(job_id: str) -> bool:
    current = db.get_generation(job_id)
    return current is not None and current["status"] == "cancelled"


def _progress(job_id: str, stage: str, progress: float, **extra: Any) -> None:
    db.update_generation(
        job_id,
        guard_status="running",
        stage=stage,
        progress=round(float(progress), 1),
        **extra,
    )


def _friendly_error(exc: Exception) -> str:
    if isinstance(exc, EngineError):
        return exc.user_message()
    if isinstance(exc, JobProblem):
        return str(exc)
    return f"Generation failed: {str(exc)[:300] or exc.__class__.__name__}"


def _run_job(job_id: str) -> None:
    started = time.monotonic()

    if not db.claim_job(job_id):
        return

    job = db.get_generation_record(job_id)
    if job is None:
        return

    engine_id: str = job["engine"]
    spec = ENGINE_SPECS.get(engine_id)
    if spec is None:
        db.finish_generation(
            job_id,
            "failed",
            stage="Failed",
            error=f"Unknown engine: {engine_id}",
            completed_at=db.now_iso(),
        )
        return

    reference_rel = job.get("reference_file")
    reference_path = (DATA_DIR / reference_rel) if reference_rel else None
    text = job["text"]
    language = job["language"]
    settings = _decode_settings(job.get("settings_json"))
    base_seed = int(job["seed"])
    output_dir = GENERATIONS_DIR / job_id

    try:
        if reference_path is None or not reference_path.is_file():
            raise JobProblem("The voice reference for this job was removed. Add the voice again and retry.")

        _progress(job_id, f"Loading {spec['label']}", 4)
        engine_manager.load(engine_id)
        _check_cancel(job_id)

        _progress(job_id, "Reading voice reference", 10)
        engine_manager.prepare_conditionals(engine_id, reference_path, settings)
        _check_cancel(job_id)

        effective_text = strip_event_tags(text) if engine_id == "multilingual" else text
        chunks = split_text(effective_text, MAX_CHUNK_CHARS)
        if not chunks:
            raise JobProblem("Add some words to speak before generating.")

        total = len(chunks)
        db.update_generation(
            job_id,
            guard_status="running",
            total_chunks=total,
            completed_chunks=0,
            stage=f"Generating part 1 of {total}",
            progress=12,
        )

        generated: list[tuple[np.ndarray, bool]] = []
        sample_rate = 24000

        for index, chunk in enumerate(chunks):
            if _cancel_requested(job_id) or _db_cancelled(job_id):
                raise JobCancelled()

            _progress(
                job_id,
                f"Generating part {index + 1} of {total}",
                12 + 82 * (index / total),
            )

            last_error: EngineError | None = None
            samples: np.ndarray | None = None
            for attempt in range(2):
                chunk_seed = ((base_seed + index * 101 + attempt * 7919) % 2_147_483_646) + 1
                try:
                    samples, sample_rate = engine_manager.generate_chunk(
                        engine_id,
                        chunk["text"],
                        language,
                        settings,
                        chunk_seed,
                    )
                    if samples is None or samples.size == 0:
                        raise EngineError("The engine returned no audio for this part.", code="empty_audio")
                    break
                except EngineError as exc:
                    last_error = exc
                    logger.warning(
                        "Part %s of job %s failed on attempt %s: %s | %s",
                        index + 1,
                        job_id,
                        attempt + 1,
                        exc.message,
                        exc.detail,
                    )
                    if exc.code in ("oom", "not_loaded", "load_failed", "missing_dependency"):
                        raise
                    if _cancel_requested(job_id) or _db_cancelled(job_id):
                        raise JobCancelled()

            if samples is None:
                raise last_error or EngineError("Generation failed for one part of the script.")

            if _cancel_requested(job_id) or _db_cancelled(job_id):
                raise JobCancelled()

            generated.append((samples, bool(chunk.get("paragraph_end"))))
            _progress(
                job_id,
                f"Generated {index + 1} of {total} parts",
                12 + 82 * ((index + 1) / total),
                completed_chunks=index + 1,
            )

        if _cancel_requested(job_id) or _db_cancelled(job_id):
            raise JobCancelled()

        _progress(job_id, "Stitching recording", 96)
        stitched = audio.stitch_chunks(generated, sample_rate)
        output_dir.mkdir(parents=True, exist_ok=True)
        output_path = output_dir / "output.wav"
        audio.write_wav(output_path, stitched, sample_rate)

        peaks = audio.waveform_peaks(stitched)
        duration = len(stitched) / sample_rate
        elapsed = round(time.monotonic() - started, 2)

        changed = db.finish_generation(
            job_id,
            "done",
            progress=100,
            stage="Ready",
            error=None,
            output_file=f"generations/{job_id}/output.wav",
            duration_s=round(duration, 2),
            elapsed_s=elapsed,
            waveform_json=peaks,
            completed_at=db.now_iso(),
            total_chunks=total,
            completed_chunks=total,
        )
        if not changed:
            # The job was cancelled in the last moment before completion.
            shutil.rmtree(output_dir, ignore_errors=True)
            return
        logger.info("Job %s finished in %.1fs (%s, %d chars)", job_id, elapsed, engine_id, len(text))

    except JobCancelled:
        logger.info("Job %s cancelled", job_id)
        db.update_generation(
            job_id,
            guard_status="running",
            status="cancelled",
            stage="Cancelled",
            completed_at=db.now_iso(),
        )
        shutil.rmtree(output_dir, ignore_errors=True)

    except Exception as exc:
        elapsed = round(time.monotonic() - started, 2)
        message = _friendly_error(exc)
        if isinstance(exc, EngineError):
            logger.error("Job %s failed: %s | %s", job_id, exc.message, exc.detail)
        elif isinstance(exc, JobProblem):
            logger.warning("Job %s stopped: %s", job_id, exc)
        else:
            logger.error("Job %s failed:\n%s", job_id, traceback.format_exc())
        changed = db.finish_generation(
            job_id,
            "failed",
            stage="Failed",
            error=message,
            elapsed_s=elapsed,
            completed_at=db.now_iso(),
        )
        if changed:
            shutil.rmtree(output_dir, ignore_errors=True)


def _decode_settings(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        value = json.loads(raw)
        return value if isinstance(value, dict) else {}
    except (TypeError, ValueError):
        return {}


class JobQueue:
    def __init__(self) -> None:
        self._queue: queue.Queue[str | None] = queue.Queue()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()

    def start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(target=self._loop, name="echoform-worker", daemon=True)
            self._thread.start()

    def enqueue(self, job_id: str) -> None:
        self.start()
        self._queue.put(job_id)

    def stop(self) -> None:
        self._queue.put(None)
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=2.0)

    def _loop(self) -> None:
        while True:
            job_id = self._queue.get()
            try:
                if job_id is None:
                    return
                if _cancel_requested(job_id) or _db_cancelled(job_id):
                    continue
                _run_job(job_id)
            except Exception:
                logger.exception("Unexpected worker error")
            finally:
                if job_id is not None:
                    _clear_cancel(job_id)
                self._queue.task_done()


job_queue = JobQueue()
