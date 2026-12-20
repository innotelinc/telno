"""SQLite persistence for voice profiles and generation jobs."""

from __future__ import annotations

import json
import logging
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .config import DB_PATH

ACTIVE_STATUSES = ("queued", "running")
TERMINAL_STATUSES = ("done", "failed", "cancelled")

logger = logging.getLogger("echo.db")
LEGACY_DB_NAME = "echoform.db"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _database_is_empty(path: Path) -> bool:
    """True only for a readable database with no voices and no generations."""
    try:
        conn = sqlite3.connect(path, timeout=15)
    except sqlite3.Error:
        return False
    try:
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
        for table in ("voices", "generations"):
            if table in tables:
                count = conn.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
                if count:
                    return False
        return True
    except sqlite3.Error:
        return False
    finally:
        conn.close()


def migrate_legacy_database() -> bool:
    """Copy data/echoform.db to data/echo.db once, before the renamed app uses it.

    The old database is kept as a backup. An existing echo.db with data is never
    overwritten; an empty echo.db from an earlier start is replaced because it
    has nothing to lose.
    """
    legacy_path = DB_PATH.with_name(LEGACY_DB_NAME)
    if not legacy_path.is_file():
        return False
    if DB_PATH.exists() and not _database_is_empty(DB_PATH):
        return False

    staging_path = DB_PATH.with_name(f"{DB_PATH.name}.migrating")
    staging_path.unlink(missing_ok=True)
    source = None
    target = None
    existed = DB_PATH.exists()
    try:
        # SQLite's backup API reads committed pages from the WAL too. When an
        # empty echo.db already exists, copy into it so its open handles and
        # sidecar files stay valid on Windows.
        source = sqlite3.connect(legacy_path, timeout=15)
        target = sqlite3.connect(DB_PATH if existed else staging_path, timeout=15)
        source.backup(target)
        target.close()
        target = None
        source.close()
        source = None
        if not existed:
            for suffix in ("-wal", "-shm"):
                DB_PATH.with_name(DB_PATH.name + suffix).unlink(missing_ok=True)
            staging_path.replace(DB_PATH)
    except (OSError, sqlite3.Error) as exc:
        logger.warning("Could not migrate legacy database %s to %s: %s", legacy_path, DB_PATH, exc)
        return False
    finally:
        if target is not None:
            target.close()
        if source is not None:
            source.close()
        staging_path.unlink(missing_ok=True)
    logger.info("Migrated legacy voice database %s to %s", legacy_path, DB_PATH)
    return True


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 8000")
    return conn


def init_db() -> None:
    migrate_legacy_database()
    with connect() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS voices (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                language TEXT NOT NULL DEFAULT 'en',
                consent_type TEXT NOT NULL,
                consent_note TEXT NOT NULL DEFAULT '',
                consent_at TEXT NOT NULL,
                created_at TEXT NOT NULL,
                duration_s REAL NOT NULL,
                original_duration_s REAL NOT NULL,
                sample_rate INTEGER NOT NULL,
                quality_score INTEGER NOT NULL,
                quality_label TEXT NOT NULL,
                metrics_json TEXT NOT NULL,
                waveform_json TEXT NOT NULL,
                reference_file TEXT NOT NULL,
                consent_audio_file TEXT NOT NULL DEFAULT '',
                size_bytes INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS generations (
                id TEXT PRIMARY KEY,
                voice_id TEXT REFERENCES voices(id) ON DELETE SET NULL,
                voice_name TEXT NOT NULL,
                engine TEXT NOT NULL,
                language TEXT NOT NULL DEFAULT 'en',
                text TEXT NOT NULL,
                settings_json TEXT NOT NULL,
                seed INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued',
                progress REAL NOT NULL DEFAULT 0,
                stage TEXT NOT NULL DEFAULT 'Queued',
                error TEXT,
                output_file TEXT,
                duration_s REAL,
                elapsed_s REAL,
                total_chunks INTEGER NOT NULL DEFAULT 0,
                completed_chunks INTEGER NOT NULL DEFAULT 0,
                waveform_json TEXT NOT NULL DEFAULT '[]',
                char_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                started_at TEXT,
                completed_at TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_generations_created
                ON generations(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_generations_voice
                ON generations(voice_id, status);

            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                email TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL DEFAULT '',
                password_hash TEXT NOT NULL DEFAULT '',
                auth_source TEXT NOT NULL DEFAULT 'local',
                role TEXT NOT NULL DEFAULT 'member',
                created_at TEXT NOT NULL,
                last_login_at TEXT,
                disabled INTEGER NOT NULL DEFAULT 0,
                disabled_at TEXT
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS api_keys (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                prefix TEXT NOT NULL,
                key_hash TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL,
                last_used_at TEXT
            );

            CREATE TABLE IF NOT EXISTS provider_settings (
                provider TEXT PRIMARY KEY,
                enc_key TEXT NOT NULL DEFAULT '',
                key_hint TEXT NOT NULL DEFAULT '',
                base_url TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL,
                updated_by TEXT NOT NULL DEFAULT ''
            );
            """
        )
        columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(voices)").fetchall()
        }
        if "consent_audio_file" not in columns:
            conn.execute(
                "ALTER TABLE voices ADD COLUMN consent_audio_file TEXT NOT NULL DEFAULT ''"
            )
        user_columns = {
            row["name"] for row in conn.execute("PRAGMA table_info(users)").fetchall()
        }
        if "disabled" not in user_columns:
            conn.execute(
                "ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0"
            )
        if "disabled_at" not in user_columns:
            conn.execute("ALTER TABLE users ADD COLUMN disabled_at TEXT")


def _loads(value: str | None, fallback: Any) -> Any:
    if not value:
        return fallback
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return fallback


def _voice_public(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
    data = dict(row)
    # Change the URL after a reference swap so the browser loads the new audio.
    version = f"{data.get('size_bytes', 0)}-{data['quality_score']}-{int(round(float(data['duration_s']) * 1000))}"
    return {
        "id": data["id"],
        "name": data["name"],
        "description": data["description"],
        "language": data["language"],
        "consent_type": data["consent_type"],
        "consent_note": data["consent_note"],
        "created_at": data["created_at"],
        "duration_s": data["duration_s"],
        "original_duration_s": data["original_duration_s"],
        "sample_rate": data["sample_rate"],
        "quality_score": data["quality_score"],
        "quality_label": data["quality_label"],
        "metrics": _loads(data.get("metrics_json"), {}),
        "waveform": _loads(data.get("waveform_json"), []),
        "preview_url": f"/api/voices/{data['id']}/reference?v={version}",
        "has_consent_audio": bool(data.get("consent_audio_file")),
        "consent_audio_url": (
            f"/api/voices/{data['id']}/consent-audio" if data.get("consent_audio_file") else None
        ),
    }


def _generation_public(row: sqlite3.Row | dict[str, Any]) -> dict[str, Any]:
    data = dict(row)
    has_audio = data.get("status") == "done" and bool(data.get("output_file"))
    return {
        "id": data["id"],
        "voice_id": data.get("voice_id"),
        "voice_name": data["voice_name"],
        "engine": data["engine"],
        "language": data["language"],
        "text": data["text"],
        "settings": _loads(data.get("settings_json"), {}),
        "seed": data["seed"],
        "status": data["status"],
        "progress": data["progress"],
        "stage": data["stage"],
        "error": data.get("error"),
        "duration_s": data.get("duration_s"),
        "elapsed_s": data.get("elapsed_s"),
        "total_chunks": data.get("total_chunks", 0),
        "completed_chunks": data.get("completed_chunks", 0),
        "waveform": _loads(data.get("waveform_json"), []),
        "char_count": data.get("char_count", 0),
        "created_at": data["created_at"],
        "started_at": data.get("started_at"),
        "completed_at": data.get("completed_at"),
        "audio_url": f"/api/generations/{data['id']}/audio" if has_audio else None,
    }


# ---------------------------------------------------------------- voices


def list_voices() -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM voices ORDER BY created_at DESC").fetchall()
    return [_voice_public(row) for row in rows]


def list_voices_raw() -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM voices ORDER BY created_at DESC").fetchall()
    return [dict(row) for row in rows]


def list_voice_ids() -> set[str]:
    with connect() as conn:
        rows = conn.execute("SELECT id FROM voices").fetchall()
    return {str(row["id"]) for row in rows}


def get_voice(voice_id: str) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM voices WHERE id = ?", (voice_id,)).fetchone()
    return _voice_public(row) if row else None


def get_voice_raw(voice_id: str) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM voices WHERE id = ?", (voice_id,)).fetchone()
    return dict(row) if row else None


def insert_voice(record: dict[str, Any]) -> dict[str, Any]:
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO voices (
                id, name, description, language, consent_type, consent_note,
                consent_at, created_at, duration_s, original_duration_s,
                sample_rate, quality_score, quality_label, metrics_json,
                waveform_json, reference_file, consent_audio_file, size_bytes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                record["id"],
                record["name"],
                record["description"],
                record["language"],
                record["consent_type"],
                record["consent_note"],
                record["consent_at"],
                record["created_at"],
                record["duration_s"],
                record["original_duration_s"],
                record["sample_rate"],
                record["quality_score"],
                record["quality_label"],
                json.dumps(record["metrics"]),
                json.dumps(record["waveform"]),
                record["reference_file"],
                record.get("consent_audio_file", ""),
                record["size_bytes"],
            ),
        )
    return get_voice(record["id"])  # type: ignore[return-value]


def update_voice_consent_audio(voice_id: str, consent_audio_file: str) -> dict[str, Any] | None:
    with connect() as conn:
        cur = conn.execute(
            "UPDATE voices SET consent_audio_file = ? WHERE id = ?",
            (consent_audio_file, voice_id),
        )
    if cur.rowcount == 0:
        return None
    return get_voice(voice_id)


def update_voice_profile(
    voice_id: str, *, name: str, description: str, consent_note: str
) -> dict[str, Any] | None:
    with connect() as conn:
        cur = conn.execute(
            "UPDATE voices SET name = ?, description = ?, consent_note = ? WHERE id = ?",
            (name, description, consent_note, voice_id),
        )
    if cur.rowcount == 0:
        return None
    return get_voice(voice_id)


def replace_voice_reference(
    voice_id: str, *, analysis: dict[str, Any], waveform: list[Any], size_bytes: int
) -> dict[str, Any] | None:
    with connect() as conn:
        cur = conn.execute(
            """
            UPDATE voices
            SET duration_s = ?, original_duration_s = ?, sample_rate = ?,
                quality_score = ?, quality_label = ?, metrics_json = ?,
                waveform_json = ?, size_bytes = ?
            WHERE id = ?
            """,
            (
                float(analysis["duration_s"]),
                float(analysis["original_duration_s"]),
                int(analysis["sample_rate"]),
                int(analysis["quality_score"]),
                str(analysis["quality_label"]),
                json.dumps(analysis),
                json.dumps(waveform),
                int(size_bytes),
                voice_id,
            ),
        )
    if cur.rowcount == 0:
        return None
    return get_voice(voice_id)


def delete_voice(voice_id: str) -> bool:
    with connect() as conn:
        cur = conn.execute("DELETE FROM voices WHERE id = ?", (voice_id,))
    return cur.rowcount > 0


def active_jobs_for_voice(voice_id: str) -> int:
    with connect() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS n FROM generations WHERE voice_id = ? AND status IN ('queued', 'running')",
            (voice_id,),
        ).fetchone()
    return int(row["n"])


# ----------------------------------------------------------- generations


def insert_generation(record: dict[str, Any]) -> dict[str, Any]:
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO generations (
                id, voice_id, voice_name, engine, language, text,
                settings_json, seed, status, progress, stage, total_chunks,
                completed_chunks, waveform_json, char_count, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                record["id"],
                record["voice_id"],
                record["voice_name"],
                record["engine"],
                record["language"],
                record["text"],
                json.dumps(record["settings"]),
                record["seed"],
                record.get("status", "queued"),
                record.get("progress", 0.0),
                record.get("stage", "Queued"),
                record.get("total_chunks", 0),
                record.get("completed_chunks", 0),
                "[]",
                record["char_count"],
                record["created_at"],
            ),
        )
    return get_generation(record["id"])  # type: ignore[return-value]


def get_generation(generation_id: str) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM generations WHERE id = ?", (generation_id,)).fetchone()
    return _generation_public(row) if row else None


def get_generation_record(generation_id: str) -> dict[str, Any] | None:
    """Raw generation data joined with the voice reference path."""
    with connect() as conn:
        row = conn.execute(
            """
            SELECT g.*, v.reference_file AS reference_file
            FROM generations g
            LEFT JOIN voices v ON v.id = g.voice_id
            WHERE g.id = ?
            """,
            (generation_id,),
        ).fetchone()
    return dict(row) if row else None


def list_generations(limit: int = 60, offset: int = 0) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM generations ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
            (limit, max(0, offset)),
        ).fetchall()
    return [_generation_public(row) for row in rows]


def query_generations(
    *,
    status: str = "all",
    voice: str = "",
    query: str = "",
    limit: int = 60,
    offset: int = 0,
) -> dict[str, Any]:
    """Filtered, paged generations with tab counts and voice names."""
    clauses: list[str] = []
    params: list[Any] = []
    if status == "done":
        clauses.append("status = 'done'")
    elif status == "active":
        clauses.append("status IN ('queued', 'running')")
    elif status == "problem":
        clauses.append("status IN ('failed', 'cancelled')")
    if voice:
        clauses.append("voice_name = ?")
        params.append(voice)
    needle = query.strip().lower()
    if needle:
        clauses.append("(instr(casefold(text), ?) > 0 OR instr(casefold(voice_name), ?) > 0)")
        params.extend([needle, needle])
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    with connect() as conn:
        # SQLite LOWER() only folds ASCII. casefold() uses Python's Unicode lower().
        conn.create_function("casefold", 1, lambda value: str(value or "").lower())
        total = conn.execute(
            f"SELECT COUNT(*) AS n FROM generations {where}", params
        ).fetchone()["n"]
        rows = conn.execute(
            f"SELECT * FROM generations {where} "
            "ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
            [*params, limit, max(0, offset)],
        ).fetchall()
        summary = conn.execute(
            """
            SELECT
                COUNT(*) AS all_count,
                COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done_count,
                COALESCE(SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END), 0) AS active_count,
                COALESCE(SUM(CASE WHEN status IN ('failed', 'cancelled') THEN 1 ELSE 0 END), 0) AS problem_count
            FROM generations
            """
        ).fetchone()
        voice_rows = conn.execute("SELECT DISTINCT voice_name FROM generations").fetchall()
    voices = sorted((str(row["voice_name"]) for row in voice_rows), key=lambda name: name.lower())
    return {
        "items": [_generation_public(row) for row in rows],
        "total": int(total),
        "counts": {
            "all": int(summary["all_count"]),
            "done": int(summary["done_count"]),
            "active": int(summary["active_count"]),
            "problem": int(summary["problem_count"]),
        },
        "voices": voices,
    }


def list_done_generations_raw() -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            """
            SELECT * FROM generations
            WHERE status = 'done' AND output_file IS NOT NULL AND output_file != ''
            ORDER BY created_at DESC
            """
        ).fetchall()
    return [dict(row) for row in rows]


def update_generation(
    generation_id: str,
    *,
    guard_status: str | None = None,
    **fields: Any,
) -> int:
    """Update a generation. Returns the number of changed rows."""
    allowed = {
        "status",
        "progress",
        "stage",
        "error",
        "output_file",
        "duration_s",
        "elapsed_s",
        "total_chunks",
        "completed_chunks",
        "waveform_json",
        "completed_at",
        "started_at",
    }
    assignments: list[str] = []
    values: list[Any] = []
    for key, value in fields.items():
        if key not in allowed:
            continue
        if key == "waveform_json" and not isinstance(value, str):
            value = json.dumps(value)
        assignments.append(f"{key} = ?")
        values.append(value)
    if not assignments:
        return 0
    sql = f"UPDATE generations SET {', '.join(assignments)} WHERE id = ?"
    values.append(generation_id)
    if guard_status is not None:
        sql += " AND status = ?"
        values.append(guard_status)
    with connect() as conn:
        cur = conn.execute(sql, values)
    return cur.rowcount


def claim_job(generation_id: str) -> bool:
    with connect() as conn:
        cur = conn.execute(
            """
            UPDATE generations
            SET status = 'running', stage = 'Preparing engine', progress = 2, started_at = ?
            WHERE id = ? AND status = 'queued'
            """,
            (now_iso(), generation_id),
        )
    return cur.rowcount > 0


def finish_generation(generation_id: str, status: str, **fields: Any) -> int:
    assert status in TERMINAL_STATUSES
    return update_generation(generation_id, guard_status="running", status=status, **fields)


def cancel_generation(generation_id: str) -> int:
    with connect() as conn:
        cur = conn.execute(
            """
            UPDATE generations
            SET status = 'cancelled', stage = 'Cancelled', completed_at = ?
            WHERE id = ? AND status IN ('queued', 'running')
            """,
            (now_iso(), generation_id),
        )
    return cur.rowcount


def delete_generation(generation_id: str) -> bool:
    with connect() as conn:
        cur = conn.execute("DELETE FROM generations WHERE id = ?", (generation_id,))
    return cur.rowcount > 0


def recover_stale_jobs() -> int:
    with connect() as conn:
        cur = conn.execute(
            """
            UPDATE generations
            SET status = 'failed', stage = 'Interrupted',
                error = 'The server restarted before this recording finished. Generate it again.',
                completed_at = ?
            WHERE status IN ('queued', 'running')
            """,
            (now_iso(),),
        )
    return cur.rowcount


def stats() -> dict[str, int]:
    with connect() as conn:
        voices = conn.execute("SELECT COUNT(*) AS n FROM voices").fetchone()["n"]
        gens = conn.execute("SELECT COUNT(*) AS n FROM generations").fetchone()["n"]
        done = conn.execute("SELECT COUNT(*) AS n FROM generations WHERE status = 'done'").fetchone()["n"]
    return {"voices": int(voices), "generations": int(gens), "recordings": int(done)}
