"""Reference-audio analysis, cleanup, waveform peaks, and WAV output."""

from __future__ import annotations

import io
import math
import os
import wave
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

from .config import (
    MAX_REF_SECONDS,
    MAX_UPLOAD_BYTES,
    MAX_UPLOAD_SECONDS,
    MIN_REF_SECONDS,
    MODEL_SR,
)


class AudioError(Exception):
    """A user-facing problem with a reference recording."""


def _db(value: float) -> float:
    return float(20.0 * math.log10(max(float(value), 1e-9)))


def _frame_levels(samples: np.ndarray, sr: int, frame_s: float = 0.02, hop_s: float = 0.01) -> np.ndarray:
    frame = max(1, int(frame_s * sr))
    hop = max(1, int(hop_s * sr))
    if len(samples) < frame:
        samples = np.pad(samples, (0, frame - len(samples)))
    count = 1 + (len(samples) - frame) // hop
    starts = np.arange(count) * hop
    frames = samples[starts[:, None] + np.arange(frame)[None, :]]
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    return 20.0 * np.log10(rms + 1e-9)


def waveform_peaks(samples: np.ndarray, buckets: int = 160) -> list[float]:
    """Downsample audio into normalized peak bars for display."""
    if samples.size == 0:
        return [0.0] * buckets
    segments = np.array_split(np.abs(samples.astype(np.float32, copy=False)), buckets)
    peaks = np.array([float(segment.max()) if segment.size else 0.0 for segment in segments])
    top = float(peaks.max())
    if top <= 1e-9:
        return [0.0] * buckets
    peaks = peaks / top
    return [round(float(x), 3) for x in peaks]


def waveform_from_wav(path: Path, buckets: int = 160) -> list[float]:
    try:
        data, _ = sf.read(str(path), dtype="float32", always_2d=True)
        mono = data.mean(axis=1)
        return waveform_peaks(mono, buckets)
    except Exception:
        return [0.0] * buckets


def _score_reference(
    *,
    duration: float,
    clipping_ratio: float,
    noise_floor_db: float,
    rms_db: float,
    silence_ratio: float,
    was_truncated: bool,
) -> tuple[int, str]:
    if 7.0 <= duration <= 13.0:
        duration_score = 100.0
    elif 6.0 <= duration <= 15.0:
        duration_score = 86.0
    elif duration < 6.0:
        duration_score = 58.0
    else:
        duration_score = 80.0

    if clipping_ratio <= 0.0002:
        clip_score = 100.0
    elif clipping_ratio <= 0.002:
        clip_score = 82.0
    elif clipping_ratio <= 0.01:
        clip_score = 55.0
    else:
        clip_score = 20.0

    if noise_floor_db <= -55.0:
        noise_score = 100.0
    elif noise_floor_db <= -45.0:
        noise_score = 86.0
    elif noise_floor_db <= -38.0:
        noise_score = 66.0
    elif noise_floor_db <= -30.0:
        noise_score = 40.0
    else:
        noise_score = 15.0

    if -25.0 <= rms_db <= -12.0:
        loud_score = 100.0
    elif -31.0 <= rms_db <= -8.0:
        loud_score = 80.0
    elif -37.0 <= rms_db <= -5.0:
        loud_score = 55.0
    else:
        loud_score = 25.0

    if silence_ratio <= 0.20:
        silence_score = 100.0
    elif silence_ratio <= 0.35:
        silence_score = 78.0
    elif silence_ratio <= 0.50:
        silence_score = 52.0
    else:
        silence_score = 22.0

    score = round(
        0.22 * duration_score
        + 0.22 * clip_score
        + 0.25 * noise_score
        + 0.11 * loud_score
        + 0.20 * silence_score
    )
    if was_truncated:
        score = max(0, score - 4)
    score = int(max(0, min(100, score)))
    if score >= 85:
        label = "Excellent"
    elif score >= 70:
        label = "Good"
    elif score >= 50:
        label = "Fair"
    else:
        label = "Poor"
    return score, label


def analyze_reference(
    raw_bytes: bytes,
    *,
    trim_silence: bool = True,
    normalize: bool = True,
) -> tuple[bytes, dict, list[float]]:
    """Validate, clean, and analyze a reference clip.

    Returns the cleaned 24 kHz mono PCM WAV bytes, the analysis dictionary,
    and normalized waveform peaks.
    """
    if not raw_bytes:
        raise AudioError("No audio was received. Choose a recording and try again.")
    if len(raw_bytes) > MAX_UPLOAD_BYTES:
        raise AudioError("This file is too large. Use a clip under 40 MB.")

    try:
        info = sf.info(io.BytesIO(raw_bytes))
    except Exception as exc:
        raise AudioError(
            "This file is not readable audio. Use a WAV, MP3, M4A, OGG or FLAC file."
        ) from exc

    if info.frames <= 0 or info.samplerate <= 0:
        raise AudioError("This audio file is empty.")
    if info.samplerate < 8_000 or info.samplerate > 96_000:
        raise AudioError("Use audio with a sample rate between 8 kHz and 96 kHz.")
    if info.channels < 1 or info.channels > 2:
        raise AudioError("Use a mono or stereo recording.")
    if info.duration > MAX_UPLOAD_SECONDS + 1.0:
        raise AudioError(
            f"This clip is {info.duration:.0f} seconds long. Use a clip under 2 minutes; 8-12 seconds is ideal."
        )

    try:
        data, sr = sf.read(io.BytesIO(raw_bytes), dtype="float32", always_2d=True)
    except Exception as exc:
        raise AudioError("Could not decode this audio. Try a different file.") from exc

    if data.size == 0:
        raise AudioError("This audio file is empty.")

    samples = data.mean(axis=1).astype(np.float32)
    if sr != MODEL_SR:
        divisor = math.gcd(int(sr), MODEL_SR)
        samples = resample_poly(samples, MODEL_SR // divisor, sr // divisor).astype(np.float32)

    samples = np.nan_to_num(samples, nan=0.0, posinf=0.0, neginf=0.0)
    samples = samples - float(samples.mean())
    original_duration = len(samples) / MODEL_SR

    if original_duration < MIN_REF_SECONDS:
        raise AudioError(
            f"This clip is {original_duration:.1f} seconds long. Use 8-12 seconds of clear speech (at least {MIN_REF_SECONDS:.0f} seconds)."
        )

    levels = _frame_levels(samples, MODEL_SR)
    top_level = float(np.max(levels))
    threshold = max(top_level - 38.0, -52.0)
    active = np.flatnonzero(levels >= threshold)
    if active.size < 5:
        raise AudioError("No clear speech was found in this clip. Record again in a quiet room.")

    hop = int(0.01 * MODEL_SR)
    frame = int(0.02 * MODEL_SR)
    speech_start = int(active[0]) * hop
    speech_end = int(active[-1]) * hop + frame
    pad = int(0.12 * MODEL_SR)
    start = max(0, speech_start - pad)
    end = min(len(samples), speech_end + pad)

    removed_silence = 0.0
    trimmed_start_s = 0.0
    if trim_silence:
        samples = samples[start:end]
        trimmed_start_s = start / MODEL_SR
        removed_silence = max(0.0, original_duration - len(samples) / MODEL_SR)

    trimmed_duration = len(samples) / MODEL_SR
    if trimmed_duration < MIN_REF_SECONDS:
        raise AudioError(
            f"Only {trimmed_duration:.1f} seconds of speech remains after trimming silence. "
            "Use a clip with at least 6 seconds of clear speech."
        )

    truncated = False
    max_samples = int(MAX_REF_SECONDS * MODEL_SR)
    if len(samples) > max_samples:
        samples = samples[:max_samples]
        truncated = True

    duration_s = len(samples) / MODEL_SR
    levels = _frame_levels(samples, MODEL_SR)
    peak = float(np.max(np.abs(samples)))
    peak_db = _db(peak)
    rms_linear = float(np.sqrt(np.mean(samples.astype(np.float64) ** 2) + 1e-12))
    rms_db = _db(rms_linear)
    clipping_ratio = float(np.mean(np.abs(samples) >= 0.985))
    noise_floor_db = float(np.percentile(levels, 10))
    silence_ratio = float(np.mean(levels < -45.0))
    active_ratio = float(np.mean(levels >= max(float(np.max(levels)) - 35.0, -50.0)))

    score, label = _score_reference(
        duration=duration_s,
        clipping_ratio=clipping_ratio,
        noise_floor_db=noise_floor_db,
        rms_db=rms_db,
        silence_ratio=silence_ratio,
        was_truncated=truncated,
    )

    warnings: list[dict[str, str]] = []
    if clipping_ratio > 0.002:
        warnings.append(
            {"level": "warning", "message": "Some parts are clipped. Lower the recording volume and record again."}
        )
    if noise_floor_db > -40.0:
        warnings.append(
            {"level": "warning", "message": "Background noise is high. Use a quiet room or a cleaner clip."}
        )
    if duration_s < 6.0:
        warnings.append(
            {"level": "warning", "message": "This clip is short. 8-12 seconds gives a steadier voice match."}
        )
    if silence_ratio > 0.35:
        warnings.append(
            {"level": "warning", "message": "There are long pauses. A tighter, continuous clip works better."}
        )
    if rms_db < -32.0:
        warnings.append(
            {"level": "warning", "message": "The recording is quiet. Move closer to the microphone if you can."}
        )
    if truncated:
        warnings.append(
            {"level": "info", "message": "Only the first 15 seconds are used. That is the limit of the voice engine."}
        )
    if removed_silence >= 0.5:
        warnings.append(
            {"level": "info", "message": f"Removed {removed_silence:.1f} seconds of silence from the edges."}
        )
    if not warnings:
        warnings.append(
            {"level": "good", "message": "Clean speech detected. This reference is ready to clone."}
        )

    # Level cleanup happens after scoring so the score reflects the original capture.
    if normalize and peak > 1e-6:
        target_gain = 10.0 ** ((-20.0 - rms_db) / 20.0)
        peak_safe_gain = 0.95 / peak
        gain = min(target_gain, peak_safe_gain)
        samples = samples * float(gain)

    fade = min(int(0.01 * MODEL_SR), max(1, len(samples) // 4))
    if fade > 1:
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        samples[:fade] *= ramp
        samples[-fade:] *= ramp[::-1]

    samples = np.clip(samples, -1.0, 1.0).astype(np.float32)
    rms_after_db = _db(float(np.sqrt(np.mean(samples.astype(np.float64) ** 2) + 1e-12)))
    wav_bytes = _encode_wav(samples, MODEL_SR)
    peaks = waveform_peaks(samples)

    analysis = {
        "duration_s": round(duration_s, 2),
        "original_duration_s": round(original_duration, 2),
        "trimmed_start_s": round(trimmed_start_s, 2),
        "removed_silence_s": round(removed_silence, 2),
        "truncated": truncated,
        "sample_rate": MODEL_SR,
        "peak_db": round(peak_db, 1),
        "rms_db": round(rms_db, 1),
        "loudness_after_db": round(rms_after_db, 1),
        "noise_floor_db": round(noise_floor_db, 1),
        "clipping_percent": round(clipping_ratio * 100.0, 2),
        "silence_percent": round(silence_ratio * 100.0, 1),
        "active_percent": round(active_ratio * 100.0, 1),
        "quality_score": score,
        "quality_label": label,
        "warnings": warnings,
        "passed": True,
    }
    return wav_bytes, analysis, peaks


def _encode_wav(samples: np.ndarray, sr: int) -> bytes:
    pcm = np.round(np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(int(sr))
        handle.writeframes(pcm.tobytes())
    return buffer.getvalue()


def write_wav(path: Path, samples: np.ndarray, sr: int) -> None:
    """Atomically write a mono PCM16 WAV file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = _encode_wav(np.asarray(samples, dtype=np.float32), sr)
    tmp_path = path.with_name(path.name + ".tmp")
    tmp_path.write_bytes(payload)
    os.replace(tmp_path, path)


def wav_info(raw_bytes: bytes) -> dict:
    """Return duration and sample rate for a non-empty readable audio file."""
    if not raw_bytes:
        raise AudioError("The audio file is empty.")
    try:
        info = sf.info(io.BytesIO(raw_bytes))
    except Exception as exc:
        raise AudioError("The audio file is not readable audio.") from exc
    if info.frames <= 0 or info.samplerate <= 0:
        raise AudioError("The audio file is empty.")
    return {
        "duration_s": round(float(info.duration), 2),
        "sample_rate": int(info.samplerate),
        "channels": int(info.channels),
    }


def prepare_consent_audio(raw_bytes: bytes, *, sample_rate: int = 16_000) -> bytes:
    """Validate a recorded consent clip and return tiny mono 16 kHz PCM16 WAV."""
    if not raw_bytes:
        raise AudioError("No consent recording was received. Choose a recording and try again.")
    if len(raw_bytes) > 20 * 1024 * 1024:
        raise AudioError("The consent recording is too large. Use a clip under 20 MB.")
    try:
        info = sf.info(io.BytesIO(raw_bytes))
    except Exception as exc:
        raise AudioError(
            "The consent recording is not readable audio. Use a WAV, MP3, M4A, OGG or FLAC file."
        ) from exc
    if info.frames <= 0 or info.samplerate <= 0:
        raise AudioError("The consent recording is empty.")
    if info.duration > 120.0:
        raise AudioError("Keep the consent recording under 2 minutes.")
    try:
        data, sr = sf.read(io.BytesIO(raw_bytes), dtype="float32", always_2d=True)
    except Exception as exc:
        raise AudioError("Could not decode the consent recording.") from exc
    if data.size == 0:
        raise AudioError("The consent recording is empty.")
    samples = data.mean(axis=1).astype(np.float32)
    if sr != sample_rate:
        divisor = math.gcd(int(sr), sample_rate)
        samples = resample_poly(samples, sample_rate // divisor, sr // divisor).astype(np.float32)
    samples = np.nan_to_num(samples, nan=0.0, posinf=0.0, neginf=0.0)
    peak = float(np.max(np.abs(samples))) if samples.size else 0.0
    if peak > 0.99:
        samples = samples * (0.98 / peak)
    return _encode_wav(np.clip(samples, -1.0, 1.0).astype(np.float32), sample_rate)


def stitch_chunks(
    chunks: list[tuple[np.ndarray, bool]],
    sr: int,
    *,
    sentence_gap_s: float = 0.18,
    paragraph_gap_s: float = 0.42,
) -> np.ndarray:
    """Join generated chunks with short, natural pauses."""
    if not chunks:
        raise AudioError("There is no generated audio to save.")

    usable: list[tuple[np.ndarray, bool]] = []
    for samples, paragraph_end in chunks:
        clean = np.nan_to_num(
            np.asarray(samples, dtype=np.float32).reshape(-1),
            nan=0.0,
            posinf=0.0,
            neginf=0.0,
        )
        if clean.size:
            usable.append((clean, bool(paragraph_end)))

    parts: list[np.ndarray] = []
    for index, (clean, paragraph_end) in enumerate(usable):
        parts.append(clean)
        if index < len(usable) - 1:
            gap_s = paragraph_gap_s if paragraph_end else sentence_gap_s
            parts.append(np.zeros(int(gap_s * sr), dtype=np.float32))

    if not parts:
        raise AudioError("The generated audio was empty.")

    audio = np.concatenate(parts).astype(np.float32)
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak > 0.99:
        audio *= 0.98 / peak

    fade = min(int(0.01 * sr), max(1, len(audio) // 4))
    if fade > 1:
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        audio[:fade] *= ramp
        audio[-fade:] *= ramp[::-1]

    return np.clip(audio, -1.0, 1.0).astype(np.float32)
