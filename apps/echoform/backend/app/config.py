"""Central configuration and local data paths for Echoform."""

from __future__ import annotations

import os
from pathlib import Path

VERSION = "1.0.0"

APP_DIR = Path(__file__).resolve().parent
ROOT_DIR = APP_DIR.parent.parent
FRONTEND_DIST = ROOT_DIR / "frontend" / "dist"

DATA_DIR = Path(os.getenv("ECHOFORM_DATA_DIR", str(ROOT_DIR / "data"))).resolve()
VOICES_DIR = DATA_DIR / "voices"
GENERATIONS_DIR = DATA_DIR / "generations"
TMP_DIR = DATA_DIR / "tmp"
DB_PATH = DATA_DIR / "echoform.db"

MODEL_SR = 24_000
MAX_UPLOAD_BYTES = 40 * 1024 * 1024
MAX_UPLOAD_SECONDS = 120.0
MIN_REF_SECONDS = 5.05
MAX_REF_SECONDS = 15.0
MAX_TEXT_CHARS = 5_000
MAX_CHUNK_CHARS = 200

DRAFT_MAX_AGE_SECONDS = 24 * 60 * 60
HOST = os.getenv("ECHOFORM_HOST", "127.0.0.1")
PORT = int(os.getenv("ECHOFORM_PORT", "8787"))


def ensure_dirs() -> None:
    for path in (DATA_DIR, VOICES_DIR, GENERATIONS_DIR, TMP_DIR):
        path.mkdir(parents=True, exist_ok=True)


ensure_dirs()
