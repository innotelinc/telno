"""Focused backend smoke tests.

Run with: .venv/Scripts/python.exe -m unittest discover -s backend/tests -v

The generation test uses a tiny fake engine so it stays fast and offline.
It checks the queue, chunking, WAV output, and cleanup, not model quality.
"""

from __future__ import annotations

import io
import os
import shutil
import sqlite3
import sys
import tempfile
import time
import unittest
import wave
from pathlib import Path
from unittest import mock

import numpy as np

_TEMP_DATA = tempfile.mkdtemp(prefix="echo-test-")
os.environ["ECHO_DATA_DIR"] = _TEMP_DATA
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.testclient import TestClient  # noqa: E402

from app import audio, db  # noqa: E402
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
    @classmethod
    def setUpClass(cls) -> None:
        cls.client_cm = TestClient(app)
        cls.client = cls.client_cm.__enter__()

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


if __name__ == "__main__":
    unittest.main()
