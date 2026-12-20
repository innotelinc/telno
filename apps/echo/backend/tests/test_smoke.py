"""Focused backend smoke tests.

Run with: .venv/Scripts/python.exe -m unittest discover -s backend/tests -v

The generation test uses a tiny fake engine so it stays fast and offline.
It checks the queue, chunking, WAV output, and cleanup, not model quality.
"""

from __future__ import annotations

import base64
import io
import json
import os
import secrets
import shutil
import sqlite3
import sys
import tempfile
import time
import unittest
import wave
import zipfile
from pathlib import Path
from unittest import mock

import jwt
import numpy as np
from cryptography.hazmat.primitives.asymmetric import rsa

_TEMP_DATA = tempfile.mkdtemp(prefix="echo-test-")
os.environ["ECHO_DATA_DIR"] = _TEMP_DATA
os.environ["ECHO_ADMIN_EMAIL"] = "owner@echo.test"
os.environ["ECHO_ADMIN_PASSWORD"] = "test-password-123"
for _provider_env in ("NVIDIA_API_KEY", "DEEPGRAM_API_KEY", "OMNIROUTE_API_KEY"):
    os.environ.pop(_provider_env, None)
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.testclient import TestClient  # noqa: E402

from app import audio, auth, config, db, oidc, providers  # noqa: E402
from app.chunking import split_text, strip_event_tags  # noqa: E402
from app.main import app  # noqa: E402
from app.worker import engine_manager  # noqa: E402


def speech_like_wav(seconds: float = 9.0, sr: int = 24000) -> bytes:
    """A harmless voiced signal with syllable-like pulses for analysis tests."""
    t = np.arange(int(seconds * sr), dtype=np.float32) / sr
    carrier = 0.22 * np.sin(2 * np.pi * 180 * t) + 0.08 * np.sin(2 * np.pi * 360 * t)
    syllables = np.clip(np.sin(2 * np.pi * 3.1 * t), 0.0, 1.0) ** 0.6
    envelope = 0.35 + 0.65 * syllables
    samples = (carrier * envelope).astype(np.float32)
    pcm = np.round(samples * 32767).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sr)
        handle.writeframes(pcm.tobytes())
    return buffer.getvalue()


class ChunkingTests(unittest.TestCase):
    def test_respects_limit_and_keeps_paragraph_ends(self) -> None:
        text = (
            "The lighthouse had been dark for thirty years. Then a stranger climbed the stairs. "
            "Nobody knew what he carried.\n\n"
            "Some doors are only locked from the inside, and the key was never the point at all."
        )
        chunks = split_text(text, 70)
        self.assertTrue(chunks)
        self.assertTrue(all(len(chunk["text"]) <= 70 for chunk in chunks))
        self.assertTrue(chunks[-1]["paragraph_end"])
        self.assertEqual([chunk["index"] for chunk in chunks], list(range(len(chunks))))
        self.assertTrue(any(chunk["paragraph_end"] for chunk in chunks[:-1]))

    def test_abbreviations_stay_together_and_event_tags_survive(self) -> None:
        text = "Dr. Smith met Mrs. Jones at 3.5 p.m. today. [clear throat] They talked for hours."
        chunks = split_text(text, 55)
        joined = " ".join(chunk["text"] for chunk in chunks)
        self.assertIn("Dr. Smith", joined)
        self.assertIn("3.5", joined)
        self.assertIn("[clear throat]", joined)
        self.assertTrue(all(len(chunk["text"]) <= 55 for chunk in chunks))

    def test_long_word_numbers_and_cjk(self) -> None:
        long_word = "z" * 130
        chunks = split_text(f"Start {long_word} end.", 40)
        self.assertTrue(all(len(chunk["text"]) <= 40 for chunk in chunks))
        self.assertEqual(sum(chunk["text"].count("z") for chunk in chunks), 130)

        cjk = "今天天气很好，我们去公园散步吧。然后一起喝茶，聊聊最近发生的事情。"
        cjk_chunks = split_text(cjk * 3, 40)
        self.assertTrue(all(len(chunk["text"]) <= 40 for chunk in cjk_chunks))
        self.assertIn("今天天气很好", "".join(chunk["text"] for chunk in cjk_chunks))

    def test_strip_event_tags(self) -> None:
        self.assertEqual(strip_event_tags("Hello [chuckle] there [sigh]."), "Hello there.")
        self.assertEqual(strip_event_tags("Wait, [sigh] what?"), "Wait, what?")
        self.assertEqual(split_text("   \n  "), [])


class AudioTests(unittest.TestCase):
    def test_analysis_returns_clean_24k_mono_wav(self) -> None:
        wav_bytes, analysis, peaks = audio.analyze_reference(speech_like_wav(9.0))
        self.assertTrue(wav_bytes.startswith(b"RIFF"))
        self.assertEqual(analysis["sample_rate"], 24000)
        self.assertTrue(6.0 <= analysis["duration_s"] <= 15.0)
        self.assertEqual(len(peaks), 160)
        self.assertGreaterEqual(analysis["quality_score"], 0)
        self.assertLessEqual(analysis["quality_score"], 100)

    def test_short_clip_is_rejected(self) -> None:
        with self.assertRaises(audio.AudioError):
            audio.analyze_reference(speech_like_wav(2.0))

    def test_stitch_chunks_adds_gaps(self) -> None:
        block = np.ones(1000, dtype=np.float32) * 0.2
        stitched = audio.stitch_chunks([(block, False), (block, True)], 24000)
        self.assertEqual(len(stitched), 2000 + int(0.18 * 24000))


class DatabaseMigrationTests(unittest.TestCase):
    @staticmethod
    def _voice_record(voice_id: str, name: str) -> dict:
        return {
            "id": voice_id,
            "name": name,
            "description": "Saved before the rename",
            "language": "en",
            "consent_type": "self",
            "consent_note": "My own voice",
            "consent_at": "2026-12-16T00:00:00Z",
            "created_at": "2026-12-16T00:00:00Z",
            "duration_s": 9.0,
            "original_duration_s": 9.0,
            "sample_rate": 24000,
            "quality_score": 80,
            "quality_label": "Good",
            "metrics": {},
            "waveform": [],
            "reference_file": f"voices/{voice_id}/reference.wav",
            "size_bytes": 432044,
        }

    @staticmethod
    def _insert_voice_sql(conn: sqlite3.Connection, record: dict) -> None:
        conn.execute(
            """
            INSERT INTO voices (
                id, name, description, language, consent_type, consent_note,
                consent_at, created_at, duration_s, original_duration_s,
                sample_rate, quality_score, quality_label, metrics_json,
                waveform_json, reference_file, size_bytes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                "{}",
                "[]",
                record["reference_file"],
                record["size_bytes"],
            ),
        )

    def test_migrates_legacy_echoform_db_including_wal_records(self) -> None:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            legacy = Path(tmp) / "echoform.db"
            target = Path(tmp) / "echo.db"
            first = self._voice_record("a" * 32, "Legacy Voice")
            second = self._voice_record("b" * 32, "Legacy WAL Voice")
            with mock.patch.object(db, "DB_PATH", legacy):
                db.init_db()
                db.insert_voice(first)
            writer = sqlite3.connect(legacy)
            try:
                writer.execute("PRAGMA journal_mode = WAL")
                writer.execute("PRAGMA wal_autocheckpoint = 0")
                self._insert_voice_sql(writer, second)
                writer.commit()
                self.assertGreater(Path(str(legacy) + "-wal").stat().st_size, 0)
                with mock.patch.object(db, "DB_PATH", target):
                    db.init_db()
                    voices = db.list_voices()
                    self.assertEqual({voice["name"] for voice in voices}, {"Legacy Voice", "Legacy WAL Voice"})
                    raw = db.get_voice_raw(second["id"])
                    self.assertEqual(raw["reference_file"], second["reference_file"])
                    self.assertTrue(target.is_file())
                    self.assertTrue(legacy.is_file(), "the old database stays as a backup")
            finally:
                writer.close()

    def test_migrates_over_an_empty_new_database(self) -> None:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            legacy = Path(tmp) / "echoform.db"
            target = Path(tmp) / "echo.db"
            with mock.patch.object(db, "DB_PATH", target):
                db.init_db()
                self.assertEqual(db.list_voices(), [])
            first = self._voice_record("c" * 32, "Legacy Empty Target Voice")
            with mock.patch.object(db, "DB_PATH", legacy):
                db.init_db()
                db.insert_voice(first)
            with mock.patch.object(db, "DB_PATH", target):
                db.init_db()
                self.assertEqual([voice["name"] for voice in db.list_voices()], ["Legacy Empty Target Voice"])

    def test_existing_new_database_is_not_overwritten(self) -> None:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            legacy = Path(tmp) / "echoform.db"
            target = Path(tmp) / "echo.db"
            old = self._voice_record("d" * 32, "Old Voice")
            new = self._voice_record("e" * 32, "New Voice")
            with mock.patch.object(db, "DB_PATH", target):
                db.init_db()
                db.insert_voice(new)
            with mock.patch.object(db, "DB_PATH", legacy):
                db.init_db()
                db.insert_voice(old)
            with mock.patch.object(db, "DB_PATH", target):
                self.assertFalse(db.migrate_legacy_database())
                db.init_db()
                self.assertEqual([voice["name"] for voice in db.list_voices()], ["New Voice"])


class ApiFlowTests(unittest.TestCase):
    OWNER_EMAIL = "owner@echo.test"
    OWNER_PASSWORD = "test-password-123"

    @classmethod
    def setUpClass(cls) -> None:
        cls.client_cm = TestClient(app)
        cls.client = cls.client_cm.__enter__()
        login = cls.client.post(
            "/api/auth/login",
            json={"email": cls.OWNER_EMAIL, "password": cls.OWNER_PASSWORD},
        )
        assert login.status_code == 200, login.text

    def setUp(self) -> None:
        auth.login_limiter.reset()
        auth.password_change_limiter.reset()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.client_cm.__exit__(None, None, None)
        shutil.rmtree(_TEMP_DATA, ignore_errors=True)

    def test_voice_consent_and_generation_flow(self) -> None:
        client = self.client
        self.assertEqual(client.get("/api/health").json()["status"], "ok")
        system = client.get("/api/system").json()
        self.assertEqual(len(system["engines"]), 3)
        self.assertEqual(system["hardware"]["recommended_engine"], "nano")

        analyzed = client.post(
            "/api/voices/analyze",
            files={"file": ("reference.wav", speech_like_wav(9.0), "audio/wav")},
            data={"trim_silence": "true", "normalize": "true"},
        )
        self.assertEqual(analyzed.status_code, 200, analyzed.text)
        draft = analyzed.json()
        preview = client.get(draft["preview_url"])
        self.assertEqual(preview.status_code, 200)
        self.assertEqual(preview.content[:4], b"RIFF")

        payload = {
            "draft_id": draft["draft_id"],
            "name": "Test Voice",
            "description": "Smoke test",
            "consent_accepted": False,
            "consent_type": "self",
            "consent_note": "",
        }
        refused = client.post("/api/voices", json=payload)
        self.assertEqual(refused.status_code, 400)

        payload["consent_accepted"] = True
        created = client.post("/api/voices", json=payload)
        self.assertEqual(created.status_code, 201, created.text)
        voice = created.json()
        self.assertEqual(voice["name"], "Test Voice")
        self.assertEqual(client.get(f"/api/voices/{voice['id']}/reference").status_code, 200)

        empty = client.post(
            "/api/generations",
            json={"voice_id": voice["id"], "engine": "nano", "text": "   ", "language": "en"},
        )
        self.assertEqual(empty.status_code, 422)

        def fake_generate(engine_id, text, language, settings, seed):
            # 0.4 s of quiet tone per chunk.
            return (np.ones(9600, dtype=np.float32) * 0.05), 24000

        with (
            mock.patch.object(engine_manager, "load", return_value=None),
            mock.patch.object(engine_manager, "prepare_conditionals", return_value=None),
            mock.patch.object(engine_manager, "generate_chunk", side_effect=fake_generate),
        ):
            queued = client.post(
                "/api/generations",
                json={
                    "voice_id": voice["id"],
                    "engine": "nano",
                    "text": "Hello from the smoke test. This should produce two chunks.",
                    "language": "en",
                    "settings": {"seed": 42},
                },
            )
            self.assertEqual(queued.status_code, 201, queued.text)
            job_id = queued.json()["id"]

            deadline = time.time() + 15
            job = None
            while time.time() < deadline:
                job = client.get(f"/api/generations/{job_id}").json()
                if job["status"] in ("done", "failed", "cancelled"):
                    break
                time.sleep(0.1)

        self.assertIsNotNone(job)
        self.assertEqual(job["status"], "done", job)
        self.assertEqual(job["completed_chunks"], job["total_chunks"])
        self.assertGreaterEqual(job["total_chunks"], 1)
        audio_response = client.get(f"/api/generations/{job_id}/audio")
        self.assertEqual(audio_response.status_code, 200)
        self.assertEqual(audio_response.content[:4], b"RIFF")
        self.assertEqual(client.get(f"/api/generations/{job_id}/audio?download=true").status_code, 200)

        listing = client.get("/api/generations").json()
        self.assertTrue(any(item["id"] == job_id for item in listing))

        deleted_voice = client.delete(f"/api/voices/{voice['id']}")
        self.assertEqual(deleted_voice.status_code, 204)
        self.assertNotIn(voice["id"], [item["id"] for item in client.get("/api/voices").json()])
        self.assertEqual(client.delete(f"/api/generations/{job_id}").status_code, 204)
        self.assertEqual(client.get(f"/api/generations/{job_id}").status_code, 404)

    def _analyze(self, seconds: float = 9.0) -> dict:
        analyzed = self.client.post(
            "/api/voices/analyze",
            files={"file": ("reference.wav", speech_like_wav(seconds), "audio/wav")},
        )
        self.assertEqual(analyzed.status_code, 200, analyzed.text)
        return analyzed.json()

    def _create_voice(self, draft_id: str, **overrides) -> dict:
        payload = {
            "draft_id": draft_id,
            "name": "Original Voice",
            "description": "First note",
            "consent_accepted": True,
            "consent_type": "self",
            "consent_note": "My own voice",
        }
        payload.update(overrides)
        created = self.client.post("/api/voices", json=payload)
        self.assertEqual(created.status_code, 201, created.text)
        return created.json()

    def test_export_all_recordings_as_zip(self) -> None:
        client = self.client
        draft = self._analyze(9.0)
        voice = self._create_voice(draft["draft_id"], name="Archive Voice")

        def fake_generate(engine_id, text, language, settings, seed):
            return (np.ones(4800, dtype=np.float32) * 0.05), 24000

        with (
            mock.patch.object(engine_manager, "load", return_value=None),
            mock.patch.object(engine_manager, "prepare_conditionals", return_value=None),
            mock.patch.object(engine_manager, "generate_chunk", side_effect=fake_generate),
        ):
            queued = client.post(
                "/api/generations",
                json={
                    "voice_id": voice["id"],
                    "engine": "nano",
                    "text": "Archive this take.",
                    "language": "en",
                    "settings": {"seed": 7},
                },
            )
            self.assertEqual(queued.status_code, 201, queued.text)
            job_id = queued.json()["id"]
            deadline = time.time() + 15
            job = None
            while time.time() < deadline:
                job = client.get(f"/api/generations/{job_id}").json()
                if job["status"] in ("done", "failed", "cancelled"):
                    break
                time.sleep(0.1)
        self.assertIsNotNone(job)
        self.assertEqual(job["status"], "done", job)

        exported = client.get("/api/generations/export")
        self.assertEqual(exported.status_code, 200, exported.text)
        self.assertEqual(exported.headers["content-type"], "application/zip")
        self.assertIn("attachment", exported.headers["content-disposition"])
        with zipfile.ZipFile(io.BytesIO(exported.content)) as archive:
            names = archive.namelist()
            manifest = json.loads(archive.read("recordings.json"))
            entry = next(item for item in manifest["recordings"] if item["id"] == job_id)
            self.assertIn(entry["file"], names)
            self.assertEqual(entry["voice_name"], "Archive Voice")
            self.assertEqual(entry["text"], "Archive this take.")
            self.assertEqual(entry["seed"], 7)
            self.assertEqual(manifest["format"], "echo.recordings.v1")
            self.assertEqual(archive.read(entry["file"])[:4], b"RIFF")

        self.assertEqual(client.delete(f"/api/generations/{job_id}").status_code, 204)
        self.assertEqual(client.delete(f"/api/voices/{voice['id']}").status_code, 204)

    def test_generations_pagination_with_offset(self) -> None:
        client = self.client
        ids: list[str] = []
        for _ in range(3):
            gen_id = secrets.token_hex(16)
            db.insert_generation(
                {
                    "id": gen_id,
                    "voice_id": None,
                    "voice_name": "Pager",
                    "engine": "nano",
                    "language": "en",
                    "text": "Pagination take",
                    "settings": {"seed": 1},
                    "seed": 1,
                    "char_count": 15,
                    "created_at": db.now_iso(),
                }
            )
            ids.append(gen_id)
        try:
            seen: list[str] = []
            offset = 0
            for _ in range(50):
                page = client.get(f"/api/generations?limit=2&offset={offset}")
                self.assertEqual(page.status_code, 200, page.text)
                batch = page.json()
                seen.extend(item["id"] for item in batch)
                if len(batch) < 2:
                    break
                offset += 2
            self.assertEqual(len(seen), len(set(seen)))
            for gen_id in ids:
                self.assertIn(gen_id, seen)
            self.assertEqual(client.get("/api/generations?offset=-1").status_code, 422)
            self.assertEqual(client.get("/api/generations?limit=0").status_code, 422)
        finally:
            for gen_id in ids:
                db.delete_generation(gen_id)

    def test_generations_library_filters(self) -> None:
        client = self.client
        before = client.get("/api/generations/library").json()["counts"]
        rows = [
            ("lm-alpha-done", "Alpha", "done", "Hello library take", "2026-01-01T00:00:00Z"),
            ("lm-beta-failed", "Beta", "failed", "Zebrafish archive take", "2026-01-02T00:00:00Z"),
            ("lm-alpha-queued", "Alpha", "queued", "Another script take", "2026-01-03T00:00:00Z"),
        ]
        for gen_id, voice_name, status, text, created_at in rows:
            db.insert_generation(
                {
                    "id": gen_id,
                    "voice_id": None,
                    "voice_name": voice_name,
                    "engine": "nano",
                    "language": "en",
                    "text": text,
                    "settings": {"seed": 1},
                    "seed": 1,
                    "status": status,
                    "char_count": len(text),
                    "created_at": created_at,
                }
            )
        try:
            everything = client.get("/api/generations/library").json()
            self.assertEqual(everything["counts"]["all"], before["all"] + 3)
            self.assertEqual(everything["counts"]["done"], before["done"] + 1)
            self.assertEqual(everything["counts"]["active"], before["active"] + 1)
            self.assertEqual(everything["counts"]["problem"], before["problem"] + 1)
            self.assertIn("Alpha", everything["voices"])
            self.assertIn("Beta", everything["voices"])

            done = client.get("/api/generations/library?status=done").json()
            self.assertTrue(all(item["status"] == "done" for item in done["items"]))
            self.assertIn("lm-alpha-done", [item["id"] for item in done["items"]])
            self.assertNotIn("lm-beta-failed", [item["id"] for item in done["items"]])

            problem = client.get("/api/generations/library?status=problem").json()
            self.assertEqual([item["id"] for item in problem["items"]], ["lm-beta-failed"])
            self.assertEqual(problem["total"], 1)

            active = client.get("/api/generations/library?status=active").json()
            self.assertEqual([item["id"] for item in active["items"]], ["lm-alpha-queued"])

            alpha = client.get("/api/generations/library?voice=Alpha").json()
            self.assertEqual(
                [item["id"] for item in alpha["items"]],
                ["lm-alpha-queued", "lm-alpha-done"],
            )
            self.assertEqual(alpha["total"], 2)

            searched = client.get("/api/generations/library?q=ZEBRAFISH").json()
            self.assertEqual([item["id"] for item in searched["items"]], ["lm-beta-failed"])
            by_voice = client.get("/api/generations/library?q=beta").json()
            self.assertEqual(by_voice["total"], 1)

            combined = client.get(
                "/api/generations/library?status=done&voice=Alpha&q=hello"
            ).json()
            self.assertEqual([item["id"] for item in combined["items"]], ["lm-alpha-done"])

            paged = client.get(
                "/api/generations/library?voice=Alpha&limit=1&offset=1"
            ).json()
            self.assertEqual(paged["total"], 2)
            self.assertEqual([item["id"] for item in paged["items"]], ["lm-alpha-done"])

            self.assertEqual(client.get("/api/generations/library?status=bogus").status_code, 422)
            self.assertEqual(client.get("/api/generations/library?limit=0").status_code, 422)
            self.assertEqual(client.get("/api/generations/library?offset=-1").status_code, 422)
        finally:
            for gen_id, _, _, _, _ in rows:
                db.delete_generation(gen_id)

    def test_edit_voice_profile_and_replace_reference(self) -> None:
        client = self.client
        draft = self._analyze(9.0)
        voice = self._create_voice(draft["draft_id"])
        old_audio = client.get(f"/api/voices/{voice['id']}/reference").content

        updated = client.patch(
            f"/api/voices/{voice['id']}",
            json={
                "name": "  Renamed   Voice ",
                "description": " New   description ",
                "consent_note": " Updated  note ",
            },
        )
        self.assertEqual(updated.status_code, 200, updated.text)
        edited = updated.json()
        self.assertEqual(edited["id"], voice["id"])
        self.assertEqual(edited["name"], "Renamed Voice")
        self.assertEqual(edited["description"], "New description")
        self.assertEqual(edited["consent_note"], "Updated note")
        self.assertEqual(edited["quality_score"], voice["quality_score"])
        self.assertEqual(edited["duration_s"], voice["duration_s"])

        self.assertEqual(client.patch(f"/api/voices/{voice['id']}", json={"name": "   "}).status_code, 422)
        self.assertEqual(client.patch("/api/voices/" + "0" * 32, json={"name": "Nobody"}).status_code, 404)

        # A voice saved with permission must keep a real permission note.
        permission = self._create_voice(
            self._analyze(9.0)["draft_id"],
            name="Permission Voice",
            consent_type="permission",
            consent_note="Signed release",
        )
        try:
            cleared = client.patch(f"/api/voices/{permission['id']}", json={"consent_note": " "})
            self.assertEqual(cleared.status_code, 422)
            kept = client.patch(
                f"/api/voices/{permission['id']}",
                json={"consent_note": "New release, 16 Dec 2026"},
            )
            self.assertEqual(kept.status_code, 200, kept.text)
            self.assertEqual(kept.json()["consent_note"], "New release, 16 Dec 2026")
        finally:
            self.assertEqual(client.delete(f"/api/voices/{permission['id']}").status_code, 204)

        replacement = self._analyze(11.0)
        new_audio = client.get(replacement["preview_url"]).content
        replaced = client.post(
            f"/api/voices/{voice['id']}/reference",
            json={"draft_id": replacement["draft_id"]},
        )
        self.assertEqual(replaced.status_code, 200, replaced.text)
        refreshed = replaced.json()
        self.assertEqual(refreshed["id"], voice["id"])
        self.assertEqual(refreshed["name"], "Renamed Voice")
        self.assertEqual(refreshed["description"], "New description")
        self.assertEqual(refreshed["consent_note"], "Updated note")
        self.assertNotEqual(refreshed["duration_s"], voice["duration_s"])
        self.assertNotEqual(refreshed["preview_url"], voice["preview_url"])
        self.assertNotEqual(client.get(f"/api/voices/{voice['id']}/reference").content, old_audio)
        self.assertEqual(client.get(f"/api/voices/{voice['id']}/reference").content, new_audio)
        self.assertEqual(client.get(replacement["preview_url"]).status_code, 404)

        stale = client.post(
            f"/api/voices/{voice['id']}/reference",
            json={"draft_id": replacement["draft_id"]},
        )
        self.assertEqual(stale.status_code, 404)
        missing = client.post(
            "/api/voices/" + "0" * 32 + "/reference",
            json={"draft_id": replacement["draft_id"]},
        )
        self.assertEqual(missing.status_code, 404)
        self.assertEqual(client.delete(f"/api/voices/{voice['id']}").status_code, 204)

    def test_export_voice_for_telno(self) -> None:
        import base64

        client = self.client
        voice = self._create_voice(self._analyze(9.0)["draft_id"], name="Maya — narrator")
        exported = client.get(f"/api/voices/{voice['id']}/export")
        self.assertEqual(exported.status_code, 200, exported.text)
        self.assertIn("attachment;", exported.headers["content-disposition"])
        self.assertIn(".echo.json", exported.headers["content-disposition"])
        body = exported.json()
        self.assertEqual(body["format"], "echo.voice.v1")
        self.assertEqual(body["voice"]["name"], "Maya — narrator")
        self.assertEqual(body["voice"]["consent_type"], "self")
        self.assertEqual(body["voice"]["consent_note"], "My own voice")
        self.assertEqual(body["sample"]["mime"], "audio/wav")
        self.assertEqual(body["sample"]["sample_rate"], 24000)
        wav = base64.b64decode(body["sample"]["base64"])
        self.assertEqual(wav[:4], b"RIFF")
        self.assertEqual(wav, client.get(f"/api/voices/{voice['id']}/reference").content)
        self.assertEqual(client.get("/api/voices/" + "0" * 32 + "/export").status_code, 404)
        self.assertEqual(client.delete(f"/api/voices/{voice['id']}").status_code, 204)

    @unittest.skipUnless(os.name == "nt", "Windows file sharing behavior")
    def test_voice_save_succeeds_while_draft_is_open(self) -> None:
        """A preview reader must not block saving the voice on Windows."""
        import ctypes
        from ctypes import wintypes

        client = self.client
        analyzed = client.post(
            "/api/voices/analyze",
            files={"file": ("reference.wav", speech_like_wav(9.0), "audio/wav")},
        )
        self.assertEqual(analyzed.status_code, 200, analyzed.text)
        draft_id = analyzed.json()["draft_id"]
        draft_wav = Path(_TEMP_DATA) / "tmp" / f"{draft_id}.wav"
        draft_json = Path(_TEMP_DATA) / "tmp" / f"{draft_id}.json"
        cleaned_bytes = draft_wav.read_bytes()

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateFileW.restype = wintypes.HANDLE
        kernel32.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.LPVOID,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        invalid = ctypes.c_void_p(-1).value
        handle = kernel32.CreateFileW(
            str(draft_wav),
            0x80000000,  # GENERIC_READ
            0x1 | 0x2,  # FILE_SHARE_READ | FILE_SHARE_WRITE (no delete sharing)
            None,
            3,  # OPEN_EXISTING
            0x80,  # FILE_ATTRIBUTE_NORMAL
            None,
        )
        self.assertNotEqual(handle, invalid, "could not open the draft for the lock test")
        voice_id = None
        try:
            created = client.post(
                "/api/voices",
                json={
                    "draft_id": draft_id,
                    "name": "Locked Draft Voice",
                    "description": "Save while open",
                    "consent_accepted": True,
                    "consent_type": "synthetic",
                    "consent_note": "",
                },
            )
            self.assertEqual(created.status_code, 201, created.text)
            voice_id = created.json()["id"]
            saved = client.get(f"/api/voices/{voice_id}/reference")
            self.assertEqual(saved.status_code, 200)
            self.assertEqual(saved.content, cleaned_bytes)
        finally:
            kernel32.CloseHandle(handle)
            draft_wav.unlink(missing_ok=True)
            draft_json.unlink(missing_ok=True)
            if voice_id:
                client.delete(f"/api/voices/{voice_id}")

    @unittest.skipUnless(os.name == "nt", "Windows file sharing behavior")
    def test_delete_voice_cleans_locked_reference_later(self) -> None:
        """A locked reference folder is removed by a later cleanup pass."""
        import ctypes
        from ctypes import wintypes

        client = self.client
        analyzed = client.post(
            "/api/voices/analyze",
            files={"file": ("reference.wav", speech_like_wav(9.0), "audio/wav")},
        )
        self.assertEqual(analyzed.status_code, 200, analyzed.text)
        created = client.post(
            "/api/voices",
            json={
                "draft_id": analyzed.json()["draft_id"],
                "name": "Locked Delete Voice",
                "description": "Delete while open",
                "consent_accepted": True,
                "consent_type": "synthetic",
                "consent_note": "",
            },
        )
        self.assertEqual(created.status_code, 201, created.text)
        voice_id = created.json()["id"]
        voice_dir = Path(_TEMP_DATA) / "voices" / voice_id
        reference = voice_dir / "reference.wav"
        self.assertTrue(reference.is_file())
        # Make the folder look old so the cleanup pass does not skip it as newly created.
        old = time.time() - 120
        os.utime(voice_dir, (old, old))

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateFileW.restype = wintypes.HANDLE
        kernel32.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.LPVOID,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        invalid = ctypes.c_void_p(-1).value
        handle = kernel32.CreateFileW(
            str(reference),
            0x80000000,  # GENERIC_READ
            0x1 | 0x2,  # FILE_SHARE_READ | FILE_SHARE_WRITE (no delete sharing)
            None,
            3,  # OPEN_EXISTING
            0x80,  # FILE_ATTRIBUTE_NORMAL
            None,
        )
        self.assertNotEqual(handle, invalid, "could not open the reference for the lock test")
        try:
            deleted = client.delete(f"/api/voices/{voice_id}")
            self.assertEqual(deleted.status_code, 204)
            self.assertNotIn(voice_id, [item["id"] for item in client.get("/api/voices").json()])
            self.assertTrue(voice_dir.exists(), "a locked folder must survive the first attempt")
        finally:
            kernel32.CloseHandle(handle)

        refreshed = client.get("/api/voices")
        self.assertEqual(refreshed.status_code, 200)
        self.assertFalse(voice_dir.exists(), "the unlocked folder must be removed by cleanup")

    @unittest.skipUnless(os.name == "nt", "Windows file sharing behavior")
    def test_replace_reference_keeps_old_clip_when_file_is_locked(self) -> None:
        """A locked reference clip gives a clear error and is not half-replaced."""
        import ctypes
        from ctypes import wintypes

        client = self.client
        voice = self._create_voice(self._analyze(9.0)["draft_id"])
        voice_dir = Path(_TEMP_DATA) / "voices" / voice["id"]
        reference = voice_dir / "reference.wav"
        old_audio = reference.read_bytes()
        replacement = self._analyze(11.0)
        new_audio = client.get(replacement["preview_url"]).content

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateFileW.restype = wintypes.HANDLE
        kernel32.CreateFileW.argtypes = [
            wintypes.LPCWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.LPVOID,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.HANDLE,
        ]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        invalid = ctypes.c_void_p(-1).value
        handle = kernel32.CreateFileW(
            str(reference),
            0x80000000,  # GENERIC_READ
            0x1 | 0x2,  # FILE_SHARE_READ | FILE_SHARE_WRITE (no delete sharing)
            None,
            3,  # OPEN_EXISTING
            0x80,  # FILE_ATTRIBUTE_NORMAL
            None,
        )
        self.assertNotEqual(handle, invalid, "could not open the reference for the lock test")
        try:
            blocked = client.post(
                f"/api/voices/{voice['id']}/reference",
                json={"draft_id": replacement["draft_id"]},
            )
            self.assertEqual(blocked.status_code, 409, blocked.text)
            self.assertIn("Close any player", blocked.json()["detail"])
            self.assertEqual(reference.read_bytes(), old_audio)
            current = [item for item in client.get("/api/voices").json() if item["id"] == voice["id"]][0]
            self.assertEqual(current["duration_s"], voice["duration_s"])
            self.assertEqual(current["preview_url"], voice["preview_url"])
        finally:
            kernel32.CloseHandle(handle)
            self.assertFalse((voice_dir / "reference.wav.tmp").exists())

        try:
            retried = client.post(
                f"/api/voices/{voice['id']}/reference",
                json={"draft_id": replacement["draft_id"]},
            )
            self.assertEqual(retried.status_code, 200, retried.text)
            self.assertEqual(reference.read_bytes(), new_audio)
        finally:
            client.delete(f"/api/voices/{voice['id']}")


    def test_password_login_protects_api_and_supports_logout(self) -> None:
        anon = TestClient(app)
        self.assertEqual(anon.get("/api/health").status_code, 200)
        protected = anon.get("/api/system")
        self.assertEqual(protected.status_code, 401)
        self.assertIn("Sign in", protected.json()["detail"])
        me = anon.get("/api/auth/me").json()
        self.assertFalse(me["authenticated"])
        self.assertIsNone(me["user"])

        wrong = anon.post("/api/auth/login", json={"email": self.OWNER_EMAIL, "password": "wrong"})
        self.assertEqual(wrong.status_code, 401)
        self.assertEqual(wrong.json()["detail"], "Email or password is incorrect.")

        login = anon.post(
            "/api/auth/login",
            json={"email": self.OWNER_EMAIL, "password": self.OWNER_PASSWORD},
        )
        self.assertEqual(login.status_code, 200, login.text)
        state = login.json()
        self.assertTrue(state["authenticated"])
        self.assertEqual(state["user"]["email"], self.OWNER_EMAIL)
        self.assertEqual(state["auth_method"], "session")
        self.assertNotIn("password_hash", state["user"])
        self.assertEqual(anon.get("/api/system").status_code, 200)
        self.assertEqual(anon.get("/api/auth/me").json()["user"]["email"], self.OWNER_EMAIL)

        self.assertEqual(anon.post("/api/auth/logout").status_code, 200)
        self.assertEqual(anon.get("/api/system").status_code, 401)
        self.assertFalse(anon.get("/api/auth/me").json()["authenticated"])

    def test_api_keys_work_as_bearer_and_x_api_key_but_cannot_manage_keys(self) -> None:
        anon = TestClient(app)
        created = self.client.post("/api/auth/api-keys", json={"name": "Telno"})
        self.assertEqual(created.status_code, 201, created.text)
        body = created.json()
        raw_key = body["key"]
        key_id = body["api_key"]["id"]
        self.assertTrue(raw_key.startswith("echo_"))
        self.assertEqual(body["api_key"]["name"], "Telno")
        self.assertNotIn(raw_key, json.dumps(body["api_key"]))
        self.assertNotIn("key_hash", body["api_key"])

        listed = self.client.get("/api/auth/api-keys").json()["items"]
        self.assertTrue(any(item["id"] == key_id for item in listed))
        self.assertFalse(any("key_hash" in item for item in listed))

        bearer = anon.get("/api/system", headers={"Authorization": f"Bearer {raw_key}"})
        self.assertEqual(bearer.status_code, 200)
        me = anon.get("/api/auth/me", headers={"Authorization": f"Bearer {raw_key}"}).json()
        self.assertEqual(me["auth_method"], "api_key")
        self.assertEqual(me["user"]["email"], self.OWNER_EMAIL)
        self.assertEqual(me["api_key"]["id"], key_id)
        self.assertEqual(anon.get("/api/system", headers={"X-API-Key": raw_key}).status_code, 200)
        self.assertEqual(anon.get("/api/system", headers={"Authorization": "Bearer echo_not-a-key"}).status_code, 401)

        forbidden = anon.post(
            "/api/auth/api-keys",
            json={"name": "Nope"},
            headers={"Authorization": f"Bearer {raw_key}"},
        )
        self.assertEqual(forbidden.status_code, 403)
        self.assertEqual(
            anon.put(
                "/api/settings/providers/nvidia",
                json={"api_key": "x"},
                headers={"Authorization": f"Bearer {raw_key}"},
            ).status_code,
            403,
        )

        self.assertEqual(self.client.delete(f"/api/auth/api-keys/{key_id}").status_code, 204)
        self.assertEqual(anon.get("/api/system", headers={"Authorization": f"Bearer {raw_key}"}).status_code, 401)

    def test_sso_login_redirects_and_creates_session_for_authentik_user(self) -> None:
        anon = TestClient(app)
        with (
            mock.patch.object(config, "SSO_ENABLED", True),
            mock.patch.object(config, "SSO_PROVIDER", "Cerulean"),
            mock.patch.object(oidc, "pkce_pair", return_value=("test-verifier", "challenge")),
            mock.patch.object(
                oidc, "authorization_url", return_value="https://auth.example/application/o/authorize/?state=x"
            ),
        ):
            start = anon.get("/api/auth/sso/login", follow_redirects=False)
            self.assertEqual(start.status_code, 302)
            self.assertEqual(start.headers["location"], "https://auth.example/application/o/authorize/?state=x")
            saved = auth.read_sso_state(anon.cookies.get(auth.SSO_STATE_COOKIE, ""))
            self.assertIsNotNone(saved)
            self.assertEqual(saved["verifier"], "test-verifier")

            bad = anon.get(
                f"/api/auth/sso/callback?code=abc&state={'wrong'}",
                follow_redirects=False,
            )
            self.assertEqual(bad.status_code, 302)
            self.assertIn("sso_error=", bad.headers["location"])

            start_again = anon.get("/api/auth/sso/login", follow_redirects=False)
            self.assertEqual(start_again.status_code, 302)
            saved = auth.read_sso_state(anon.cookies.get(auth.SSO_STATE_COOKIE, ""))
            with mock.patch.object(
                oidc,
                "exchange_code",
                return_value={"email": "sso.user@innotel.us", "name": "SSO User", "sub": "sub-1"},
            ) as exchange:
                callback = anon.get(
                    f"/api/auth/sso/callback?code=code-123&state={saved['state']}",
                    follow_redirects=False,
                )
                self.assertEqual(callback.status_code, 302)
                self.assertEqual(callback.headers["location"], "/")
                exchange.assert_called_once_with("code-123", "test-verifier", saved["nonce"])
            me = anon.get("/api/auth/me").json()
            self.assertTrue(me["authenticated"])
            self.assertEqual(me["user"]["email"], "sso.user@innotel.us")
            self.assertEqual(me["user"]["auth_source"], "authentik")
            self.assertEqual(me["auth_method"], "session")
            self.assertEqual(anon.get("/api/system").status_code, 200)

    def test_provider_keys_are_encrypted_and_connection_checks_use_saved_keys(self) -> None:
        env_names = ("NVIDIA_API_KEY", "DEEPGRAM_API_KEY", "OMNIROUTE_API_KEY")
        with mock.patch.dict(os.environ, {name: "" for name in env_names}):
            listed = self.client.get("/api/settings/providers")
            self.assertEqual(listed.status_code, 200, listed.text)
            items = {item["id"]: item for item in listed.json()["items"]}
            self.assertEqual(set(items), {"nvidia", "deepgram", "omniroute"})
            self.assertFalse(items["nvidia"]["configured"])
            self.assertEqual(items["nvidia"]["base_url"], "https://integrate.api.nvidia.com/v1")
            self.assertEqual(items["deepgram"]["base_url"], "https://api.deepgram.com")
            self.assertEqual(items["omniroute"]["base_url"], "https://gateway.innotel.us/v1")

            nvidia_secret = "nvapi-test-secret-1234"
            saved = self.client.put("/api/settings/providers/nvidia", json={"api_key": nvidia_secret})
            self.assertEqual(saved.status_code, 200, saved.text)
            provider = saved.json()["provider"]
            self.assertTrue(provider["configured"])
            self.assertEqual(provider["source"], "vault")
            self.assertTrue(provider["hint"].endswith("1234"))
            self.assertNotIn(nvidia_secret, saved.text)
            with db.connect() as conn:
                stored = conn.execute("SELECT enc_key FROM provider_settings WHERE provider = 'nvidia'").fetchone()
            self.assertNotEqual(stored["enc_key"], nvidia_secret)
            self.assertTrue(stored["enc_key"].startswith("aesgcm1:"))
            self.assertEqual(providers.decrypt_secret(stored["enc_key"]), nvidia_secret)

            system = self.client.get("/api/system").json()
            nvidia_system = [item for item in system["providers"] if item["id"] == "nvidia"][0]
            self.assertTrue(nvidia_system["configured"])

            with mock.patch.object(providers, "_request_provider", return_value=(200, "{}")) as request:
                checked = self.client.post("/api/settings/providers/nvidia/test")
            self.assertEqual(checked.status_code, 200, checked.text)
            self.assertTrue(checked.json()["ok"])
            args, kwargs = request.call_args
            self.assertEqual(args[0], "https://integrate.api.nvidia.com/v1/models")
            self.assertEqual(args[1]["Authorization"], f"Bearer {nvidia_secret}")

            deepgram_secret = "dg-test-secret-5678"
            deepgram = self.client.put("/api/settings/providers/deepgram", json={"api_key": deepgram_secret})
            self.assertEqual(deepgram.status_code, 200, deepgram.text)
            with mock.patch.object(providers, "_request_provider", return_value=(403, "{\"err\":\"bad key\"}")) as request:
                failed = self.client.post("/api/settings/providers/deepgram/test")
            self.assertEqual(failed.status_code, 200)
            self.assertFalse(failed.json()["ok"])
            args, _ = request.call_args
            self.assertEqual(args[0], "https://api.deepgram.com/v1/projects")
            self.assertEqual(args[1]["Authorization"], f"Token {deepgram_secret}")

            omniroute = self.client.put(
                "/api/settings/providers/omniroute",
                json={"api_key": "omni-test-secret-9012", "base_url": "https://gateway.innotel.us/v1"},
            )
            self.assertEqual(omniroute.status_code, 200, omniroute.text)
            with mock.patch.object(providers, "_request_provider", return_value=(200, "{}")) as request:
                checked = self.client.post("/api/settings/providers/omniroute/test")
            self.assertEqual(checked.status_code, 200, checked.text)
            args, _ = request.call_args
            self.assertEqual(args[0], "https://gateway.innotel.us/v1/models")

            removed = self.client.delete("/api/settings/providers/nvidia")
            self.assertEqual(removed.status_code, 200)
            self.assertFalse(removed.json()["provider"]["configured"])
            self.assertEqual(self.client.put("/api/settings/providers/unknown", json={"api_key": "x"}).status_code, 400)
            self.client.delete("/api/settings/providers/deepgram")
            self.client.delete("/api/settings/providers/omniroute")

    def test_consent_recording_is_stored_exported_and_can_be_replaced(self) -> None:
        client = self.client
        draft = self._analyze(9.0)
        uploaded = client.post(
            "/api/voices/consent-audio",
            files={"file": ("consent.wav", speech_like_wav(3.0, sr=16000), "audio/wav")},
        )
        self.assertEqual(uploaded.status_code, 200, uploaded.text)
        consent = uploaded.json()
        consent_id = consent["consent_draft_id"]
        self.assertEqual(consent["mime"], "audio/wav")
        self.assertEqual(client.get(consent["preview_url"]).content[:4], b"RIFF")

        missing = client.post(
            "/api/voices",
            json={
                "draft_id": draft["draft_id"],
                "name": "Consent Missing",
                "consent_accepted": True,
                "consent_type": "permission",
                "consent_note": "Signed release",
                "consent_audio_draft_id": "0" * 32,
            },
        )
        self.assertEqual(missing.status_code, 404)

        created = client.post(
            "/api/voices",
            json={
                "draft_id": draft["draft_id"],
                "name": "Consent Voice",
                "description": "Has a recorded consent clip",
                "consent_accepted": True,
                "consent_type": "permission",
                "consent_note": "Signed release, 16 Dec 2026",
                "consent_audio_draft_id": consent_id,
            },
        )
        self.assertEqual(created.status_code, 201, created.text)
        voice = created.json()
        try:
            self.assertTrue(voice["has_consent_audio"])
            self.assertEqual(voice["consent_audio_url"], f"/api/voices/{voice['id']}/consent-audio")
            consent_path = Path(_TEMP_DATA) / "voices" / voice["id"] / "consent.wav"
            self.assertTrue(consent_path.is_file())
            self.assertFalse((Path(_TEMP_DATA) / "tmp" / f"consent-{consent_id}.wav").exists())
            stored_audio = client.get(voice["consent_audio_url"])
            self.assertEqual(stored_audio.status_code, 200)
            self.assertEqual(stored_audio.headers["content-type"], "audio/wav")
            self.assertEqual(stored_audio.content[:4], b"RIFF")

            exported = client.get(f"/api/voices/{voice['id']}/export").json()
            self.assertIn("consent", exported)
            self.assertEqual(exported["consent"]["mime"], "audio/wav")
            self.assertEqual(base64.b64decode(exported["consent"]["base64"]), stored_audio.content)

            bad_upload = client.post(
                f"/api/voices/{voice['id']}/consent-audio",
                files={"file": ("bad.wav", b"not audio", "audio/wav")},
            )
            self.assertEqual(bad_upload.status_code, 422)

            replaced = client.post(
                f"/api/voices/{voice['id']}/consent-audio",
                files={"file": ("consent-2.wav", speech_like_wav(2.0, sr=16000), "audio/wav")},
            )
            self.assertEqual(replaced.status_code, 200, replaced.text)
            self.assertTrue(replaced.json()["has_consent_audio"])
            self.assertNotEqual(client.get(voice["consent_audio_url"]).content, stored_audio.content)

            removed = client.delete(f"/api/voices/{voice['id']}/consent-audio")
            self.assertEqual(removed.status_code, 200, removed.text)
            self.assertFalse(removed.json()["has_consent_audio"])
            self.assertFalse(consent_path.exists())
            self.assertEqual(client.get(f"/api/voices/{voice['id']}/consent-audio").status_code, 404)
            self.assertNotIn("consent", client.get(f"/api/voices/{voice['id']}/export").json())
        finally:
            client.delete(f"/api/voices/{voice['id']}")

    def test_bulk_export_import_round_trip_with_consent(self) -> None:
        client = self.client
        draft = self._analyze(9.0)
        consent = client.post(
            "/api/voices/consent-audio",
            files={"file": ("consent.wav", speech_like_wav(3.0, sr=16000), "audio/wav")},
        ).json()
        created = client.post(
            "/api/voices",
            json={
                "draft_id": draft["draft_id"],
                "name": "Backup Voice",
                "description": "Bulk copy test",
                "consent_accepted": True,
                "consent_type": "permission",
                "consent_note": "Signed release",
                "consent_audio_draft_id": consent["consent_draft_id"],
            },
        )
        self.assertEqual(created.status_code, 201, created.text)
        original = created.json()
        imported_id = None
        try:
            exported = client.get("/api/voices/export")
            self.assertEqual(exported.status_code, 200, exported.text)
            self.assertIn("attachment;", exported.headers["content-disposition"])
            self.assertIn(".echo.library.json", exported.headers["content-disposition"])
            library = exported.json()
            self.assertEqual(library["format"], "echo.library.v1")
            record = [item for item in library["voices"] if item["id"] == original["id"]][0]
            self.assertEqual(record["name"], "Backup Voice")
            self.assertEqual(record["consent_type"], "permission")
            self.assertEqual(record["consent_note"], "Signed release")
            reference_bytes = base64.b64decode(record["reference"]["base64"])
            self.assertEqual(reference_bytes[:4], b"RIFF")
            self.assertIn("consent_audio", record)
            consent_bytes = base64.b64decode(record["consent_audio"]["base64"])
            self.assertEqual(
                consent_bytes, client.get(f"/api/voices/{original['id']}/consent-audio").content
            )

            single_file = {"format": "echo.library.v1", "voices": [record]}
            duplicate = client.post("/api/voices/import", json=single_file)
            self.assertEqual(duplicate.status_code, 200, duplicate.text)
            self.assertEqual(duplicate.json()["imported"], 0)
            self.assertEqual(duplicate.json()["skipped"], 1)

            copy = dict(record)
            imported_id = secrets.token_hex(16)
            copy["id"] = imported_id
            copy["name"] = "Imported Backup Voice"
            imported = client.post("/api/voices/import", json={"format": "echo.library.v1", "voices": [copy]})
            self.assertEqual(imported.status_code, 200, imported.text)
            self.assertEqual(imported.json()["imported"], 1)
            self.assertEqual(imported.json()["skipped"], 0)
            imported_voice = imported.json()["voices"][0]
            self.assertEqual(imported_voice["id"], imported_id)
            self.assertTrue(imported_voice["has_consent_audio"])
            self.assertEqual(
                client.get(f"/api/voices/{imported_id}/consent-audio").content, consent_bytes
            )
            self.assertEqual(client.get(f"/api/voices/{imported_id}/reference").content, reference_bytes)
            imported_export = client.get(f"/api/voices/{imported_id}/export").json()
            self.assertEqual(base64.b64decode(imported_export["sample"]["base64"]), reference_bytes)
            self.assertEqual(base64.b64decode(imported_export["consent"]["base64"]), consent_bytes)

            bad_format = client.post("/api/voices/import", json={"format": "wrong", "voices": []})
            self.assertEqual(bad_format.status_code, 400)
        finally:
            client.delete(f"/api/voices/{original['id']}")
            if imported_id:
                client.delete(f"/api/voices/{imported_id}")


    def test_password_login_rate_limit_and_success_clears_email_bucket(self) -> None:
        user, password = self._make_user("rate")
        anon = TestClient(app)
        limit = config.LOGIN_MAX_ATTEMPTS
        for _ in range(limit):
            wrong = anon.post("/api/auth/login", json={"email": user["email"], "password": "wrong"})
            self.assertEqual(wrong.status_code, 401)
        blocked = anon.post("/api/auth/login", json={"email": user["email"], "password": password})
        self.assertEqual(blocked.status_code, 429, blocked.text)
        self.assertGreater(int(blocked.headers["retry-after"]), 0)
        self.assertIn("Too many sign-in attempts", blocked.json()["detail"])

        auth.login_limiter.reset()
        for _ in range(max(0, limit - 1)):
            self.assertEqual(
                anon.post("/api/auth/login", json={"email": user["email"], "password": "wrong"}).status_code,
                401,
            )
        ok = anon.post("/api/auth/login", json={"email": user["email"], "password": password})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual(ok.json()["can_change_password"], True)
        self.assertEqual(ok.json()["can_manage_users"], False)
        after = anon.post("/api/auth/login", json={"email": user["email"], "password": "wrong"})
        self.assertEqual(after.status_code, 401, "a successful login must clear the email bucket")

    def _make_user(self, prefix: str, password: str = "initial-password-1", role: str = "member", source: str = "local") -> tuple[dict, str]:
        email = f"{prefix}-{secrets.token_hex(4)}@echo.test"
        user = auth.create_user(
            email,
            prefix.title(),
            password_hash=auth.hash_password(password) if source == "local" else "",
            auth_source=source,
            role=role,
        )
        return user, password

    def test_password_change_rotates_sessions_and_rejects_sso_accounts(self) -> None:
        user, old_password = self._make_user("pwchange")
        new_password = "new-password-12345"
        first = TestClient(app)
        second = TestClient(app)
        self.assertEqual(first.post("/api/auth/login", json={"email": user["email"], "password": old_password}).status_code, 200)
        self.assertEqual(second.post("/api/auth/login", json={"email": user["email"], "password": old_password}).status_code, 200)

        wrong = first.post(
            "/api/auth/password",
            json={"current_password": "not-the-password", "new_password": new_password},
        )
        self.assertEqual(wrong.status_code, 400)
        self.assertIn("Current password", wrong.json()["detail"])
        short = first.post(
            "/api/auth/password",
            json={"current_password": old_password, "new_password": "short"},
        )
        self.assertEqual(short.status_code, 422)
        same = first.post(
            "/api/auth/password",
            json={"current_password": old_password, "new_password": old_password},
        )
        self.assertEqual(same.status_code, 400)

        changed = first.post(
            "/api/auth/password",
            json={"current_password": old_password, "new_password": new_password},
        )
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertTrue(changed.json()["ok"])
        self.assertEqual(first.get("/api/system").status_code, 200)
        self.assertEqual(second.get("/api/system").status_code, 401)
        fresh = TestClient(app)
        self.assertEqual(
            fresh.post("/api/auth/login", json={"email": user["email"], "password": old_password}).status_code,
            401,
        )
        self.assertEqual(
            fresh.post("/api/auth/login", json={"email": user["email"], "password": new_password}).status_code,
            200,
        )

        sso_user = auth.upsert_sso_user(f"sso-change-{secrets.token_hex(4)}@echo.test", "SSO Change")
        sso_token = auth.create_session(sso_user["id"])
        sso_client = TestClient(app)
        refused = sso_client.post(
            "/api/auth/password",
            json={"current_password": "anything", "new_password": new_password},
            headers={"Cookie": f"{auth.SESSION_COOKIE}={sso_token}"},
        )
        self.assertEqual(refused.status_code, 400)
        self.assertIn("single sign-on", refused.json()["detail"])

    def test_owner_password_change_survives_ensure_owner_account(self) -> None:
        email = f"env-owner-{secrets.token_hex(4)}@echo.test"
        with mock.patch.object(config, "ADMIN_EMAIL", email), mock.patch.object(
            config, "ADMIN_PASSWORD", "env-password-12345"
        ):
            owner = auth.ensure_owner_account()
            self.assertEqual(owner["role"], "owner")
            auth.update_password(owner["id"], "changed-owner-password")
            with mock.patch.object(config, "ADMIN_PASSWORD", "other-env-password"):
                again = auth.ensure_owner_account()
            self.assertEqual(again["id"], owner["id"])
            self.assertTrue(auth.verify_password("changed-owner-password", again["password_hash"]))
            self.assertFalse(auth.verify_password("other-env-password", again["password_hash"]))

    def test_admin_users_list_disable_and_enable(self) -> None:
        member, member_password = self._make_user("member")
        member_client = TestClient(app)
        login = member_client.post("/api/auth/login", json={"email": member["email"], "password": member_password})
        self.assertEqual(login.status_code, 200, login.text)
        raw_key = member_client.post("/api/auth/api-keys", json={"name": "Member key"}).json()["key"]
        anon = TestClient(app)
        self.assertEqual(anon.get("/api/system", headers={"Authorization": f"Bearer {raw_key}"}).status_code, 200)

        self.assertEqual(member_client.get("/api/admin/users").status_code, 403)
        self.assertEqual(
            member_client.patch(f"/api/admin/users/{member['id']}", json={"disabled": True}).status_code,
            403,
        )

        listed = self.client.get("/api/admin/users")
        self.assertEqual(listed.status_code, 200, listed.text)
        items = {item["id"]: item for item in listed.json()["items"]}
        self.assertIn(member["id"], items)
        self.assertEqual(items[member["id"]]["disabled"], False)
        self.assertNotIn("password_hash", listed.text)
        owner_id = self.client.get("/api/auth/me").json()["user"]["id"]
        self.assertEqual(
            self.client.patch(f"/api/admin/users/{owner_id}", json={"disabled": True}).status_code,
            400,
        )
        self.assertEqual(
            self.client.patch("/api/admin/users/missing-user", json={"disabled": True}).status_code,
            404,
        )

        disabled = self.client.patch(f"/api/admin/users/{member['id']}", json={"disabled": True})
        self.assertEqual(disabled.status_code, 200, disabled.text)
        self.assertTrue(disabled.json()["user"]["disabled"])
        self.assertEqual(member_client.get("/api/system").status_code, 401)
        self.assertFalse(member_client.get("/api/auth/me").json()["authenticated"])
        self.assertEqual(anon.get("/api/system", headers={"Authorization": f"Bearer {raw_key}"}).status_code, 401)
        self.assertEqual(
            anon.post("/api/auth/login", json={"email": member["email"], "password": member_password}).status_code,
            401,
        )

        enabled = self.client.patch(f"/api/admin/users/{member['id']}", json={"disabled": False})
        self.assertEqual(enabled.status_code, 200, enabled.text)
        self.assertFalse(enabled.json()["user"]["disabled"])
        self.assertEqual(member_client.get("/api/system").status_code, 401, "disable must delete old sessions")
        self.assertEqual(
            anon.post("/api/auth/login", json={"email": member["email"], "password": member_password}).status_code,
            200,
        )
        self.assertEqual(anon.get("/api/system", headers={"Authorization": f"Bearer {raw_key}"}).status_code, 200)

    def test_disabled_sso_account_cannot_sign_in(self) -> None:
        user = auth.upsert_sso_user(f"sso-disabled-{secrets.token_hex(4)}@echo.test", "SSO Disabled")
        auth.set_user_disabled(user["id"], True)
        anon = TestClient(app)
        with (
            mock.patch.object(config, "SSO_ENABLED", True),
            mock.patch.object(config, "SSO_PROVIDER", "Cerulean"),
            mock.patch.object(oidc, "pkce_pair", return_value=("verifier-x", "challenge")),
            mock.patch.object(oidc, "authorization_url", return_value="https://auth.example/authorize"),
        ):
            self.assertEqual(anon.get("/api/auth/sso/login", follow_redirects=False).status_code, 302)
            saved = auth.read_sso_state(anon.cookies.get(auth.SSO_STATE_COOKIE, ""))
            with mock.patch.object(
                oidc,
                "exchange_code",
                return_value={"email": user["email"], "name": "SSO Disabled", "sub": "sub-x"},
            ):
                callback = anon.get(
                    f"/api/auth/sso/callback?code=c&state={saved['state']}",
                    follow_redirects=False,
                )
        self.assertEqual(callback.status_code, 302)
        self.assertIn("sso_error=", callback.headers["location"])
        self.assertIn("disabled", callback.headers["location"].lower())
        self.assertFalse(anon.get("/api/auth/me").json()["authenticated"])


class AttemptLimiterTests(unittest.TestCase):
    def test_key_and_ip_limits(self) -> None:
        limiter = auth.AttemptLimiter(2, 60, 3)
        self.assertEqual(limiter.check("a", "1.1.1.1"), 0)
        limiter.record_failure("a", "1.1.1.1")
        limiter.record_failure("a", "1.1.1.1")
        self.assertGreater(limiter.check("a", "1.1.1.1"), 0)
        self.assertEqual(limiter.check("b", "2.2.2.2"), 0)
        limiter.record_failure("b", "1.1.1.1")
        self.assertGreater(limiter.check("c", "1.1.1.1"), 0, "the IP bucket must block a new email")
        self.assertEqual(limiter.check("c", "2.2.2.2"), 0)
        limiter.clear("a")
        self.assertEqual(limiter.check("a", "3.3.3.3"), 0, "clear removes the email bucket")
        self.assertGreater(limiter.check("a", "1.1.1.1"), 0, "clear keeps the IP bucket")


class ProviderCipherTests(unittest.TestCase):
    def test_aes_gcm_round_trip_uses_fresh_nonce_and_rejects_tampering(self) -> None:
        first = providers.encrypt_secret("provider-key-123")
        second = providers.encrypt_secret("provider-key-123")
        self.assertTrue(first.startswith("aesgcm1:"))
        self.assertNotEqual(first, second)
        self.assertEqual(providers.decrypt_secret(first), "provider-key-123")
        self.assertEqual(providers.decrypt_secret(second), "provider-key-123")
        raw = bytearray(base64.urlsafe_b64decode(first[len("aesgcm1:") :]))
        raw[-1] ^= 1
        tampered = "aesgcm1:" + base64.urlsafe_b64encode(bytes(raw)).decode("ascii")
        self.assertEqual(providers.decrypt_secret(tampered), "")
        self.assertEqual(providers.decrypt_secret("v1:" + base64.urlsafe_b64encode(b"x" * 64).decode()), "")
        self.assertEqual(providers.decrypt_secret("not-a-token"), "")


class OidcValidationTests(unittest.TestCase):
    ISSUER = "https://auth.example/application/o/echo"
    CLIENT_ID = "echo-client"
    NONCE = "nonce-1"

    @classmethod
    def setUpClass(cls) -> None:
        cls.private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(cls.private_key.public_key()))
        jwk.update({"kid": "test-key", "use": "sig", "alg": "RS256"})
        cls.jwk = jwk
        cls.config_doc = {
            "issuer": cls.ISSUER,
            "authorization_endpoint": f"{cls.ISSUER}/authorize",
            "token_endpoint": f"{cls.ISSUER}/token",
            "userinfo_endpoint": f"{cls.ISSUER}/userinfo",
            "jwks_uri": f"{cls.ISSUER}/jwks",
        }

    def _token(self, key=None, kid: str = "test-key", **overrides) -> str:
        now = int(time.time())
        payload = {
            "iss": self.ISSUER,
            "aud": self.CLIENT_ID,
            "sub": "sub-1",
            "email": "user@example.com",
            "name": "Test User",
            "nonce": self.NONCE,
            "iat": now,
            "exp": now + 300,
        }
        for name, value in overrides.items():
            if value is None:
                payload.pop(name, None)
            else:
                payload[name] = value
        return jwt.encode(payload, key or self.private_key, algorithm="RS256", headers={"kid": kid})

    def _verify(self, token: str, nonce: str = NONCE) -> dict:
        with (
            mock.patch.object(config, "SSO_CLIENT_ID", self.CLIENT_ID),
            mock.patch.object(config, "SSO_ISSUER_URL", self.ISSUER),
            mock.patch.object(config, "SSO_CLOCK_SKEW_SECONDS", 30),
            mock.patch.object(oidc, "_fetch_jwks", return_value=[self.jwk]),
        ):
            return oidc.verify_id_token(token, nonce, self.config_doc)

    def test_valid_token_is_accepted_and_trailing_slash_is_normalized(self) -> None:
        claims = self._verify(self._token(iss=self.ISSUER + "/"))
        self.assertEqual(claims["sub"], "sub-1")
        self.assertEqual(claims["email"], "user@example.com")

    def test_rejects_wrong_signature_nonce_audience_issuer_expiry_and_missing_claims(self) -> None:
        cases = {
            "wrong key": self._token(key=self.other_key),
            "wrong nonce": self._token(nonce="other-nonce"),
            "missing nonce": self._token(nonce=None),
            "wrong audience": self._token(aud="other-client"),
            "wrong issuer": self._token(iss="https://other.example/application/o/echo"),
            "expired": self._token(iat=int(time.time()) - 7200, exp=int(time.time()) - 3600),
            "missing subject": self._token(sub=None),
            "unknown key id": self._token(kid="unknown"),
        }
        for label, token in cases.items():
            with self.subTest(label=label):
                with self.assertRaises(oidc.OidcError):
                    self._verify(token)
        with self.assertRaises(oidc.OidcError):
            self._verify(self._token(), nonce="different-request-nonce")

    def test_rejects_unsigned_and_hmac_tokens(self) -> None:
        def b64(value: bytes) -> str:
            return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")

        now = int(time.time())
        payload = {
            "iss": self.ISSUER,
            "aud": self.CLIENT_ID,
            "sub": "sub-1",
            "nonce": self.NONCE,
            "iat": now,
            "exp": now + 300,
        }
        unsigned = b64(b'{"alg":"none","kid":"test-key"}') + "." + b64(json.dumps(payload).encode()) + "."
        hmac_token = jwt.encode(payload, "s" * 32, algorithm="HS256", headers={"kid": "test-key"})
        for token in (unsigned, hmac_token):
            with self.assertRaises(oidc.OidcError):
                self._verify(token)

    def test_exchange_code_requires_id_token_and_checks_userinfo_subject(self) -> None:
        token = self._token(email=None, name=None)

        def run(userinfo: dict) -> dict:
            def fake_request(url: str, **kwargs) -> dict:
                if url.endswith("/token"):
                    return {"id_token": token, "access_token": "access-1"}
                if url.endswith("/userinfo"):
                    self.assertEqual(kwargs["headers"]["Authorization"], "Bearer access-1")
                    return userinfo
                raise AssertionError(f"unexpected URL {url}")

            with (
                mock.patch.object(config, "SSO_CLIENT_ID", self.CLIENT_ID),
                mock.patch.object(config, "SSO_ISSUER_URL", self.ISSUER),
                mock.patch.object(config, "SSO_CLOCK_SKEW_SECONDS", 30),
                mock.patch.object(oidc, "endpoints", return_value=self.config_doc),
                mock.patch.object(oidc, "_fetch_jwks", return_value=[self.jwk]),
                mock.patch.object(oidc, "_request_json", side_effect=fake_request),
            ):
                return oidc.exchange_code("code-1", "verifier-1", self.NONCE)

        identity = run({"sub": "sub-1", "email": "filled@example.com", "name": "Filled Name"})
        self.assertEqual(identity["email"], "filled@example.com")
        self.assertEqual(identity["name"], "Filled Name")
        with self.assertRaises(oidc.OidcError):
            run({"sub": "other-sub", "email": "evil@example.com"})

        with (
            mock.patch.object(config, "SSO_CLIENT_ID", self.CLIENT_ID),
            mock.patch.object(config, "SSO_ISSUER_URL", self.ISSUER),
            mock.patch.object(oidc, "endpoints", return_value=self.config_doc),
            mock.patch.object(oidc, "_request_json", return_value={"access_token": "only-access"}),
        ):
            with self.assertRaises(oidc.OidcError):
                oidc.exchange_code("code-1", "verifier-1", self.NONCE)

    def test_discovery_rejects_a_different_issuer(self) -> None:
        with (
            mock.patch.object(config, "SSO_ISSUER_URL", self.ISSUER),
            mock.patch.object(config, "SSO_AUTHORIZE_URL", ""),
            mock.patch.object(config, "SSO_TOKEN_URL", ""),
            mock.patch.object(config, "SSO_USERINFO_URL", ""),
            mock.patch.object(config, "SSO_JWKS_URL", ""),
            mock.patch.object(
                oidc,
                "_request_json",
                return_value={**self.config_doc, "issuer": "https://other.example/application/o/echo"},
            ),
        ):
            with self.assertRaises(oidc.OidcError):
                oidc.endpoints()


if __name__ == "__main__":
    unittest.main()
