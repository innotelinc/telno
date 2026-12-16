# Echo in one container: the built interface and the FastAPI backend served by
# uvicorn on port 8787. Voices, the SQLite database, finished recordings and
# the model cache live under /data.
FROM node:22-bookworm-slim AS web

WORKDIR /src/frontend
COPY frontend/package.json frontend/bun.lock ./
RUN npm install --no-audit --no-fund
COPY frontend ./
RUN npm run build

# The full Python image already carries git, curl and the compiler toolchain
# (with a matching libc6-dev). Adding only the runtime audio packages avoids an
# apt libc6 upgrade, which stalls on overlayfs over ZFS.
FROM python:3.12-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends --no-upgrade \
      ffmpeg libsndfile1 libgomp1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY backend ./backend
COPY --from=web /src/frontend/dist ./frontend/dist

# CPU-only PyTorch keeps the image small enough for a CPU host. Chatterbox is
# pinned to the commit that includes the Nano model.
RUN pip install --no-cache-dir \
      --index-url https://download.pytorch.org/whl/cpu \
      "torch==2.6.0" "torchaudio==2.6.0" \
 && pip install --no-cache-dir \
      --extra-index-url https://download.pytorch.org/whl/cpu \
      "setuptools<82" \
      "chatterbox-tts @ git+https://github.com/resemble-ai/chatterbox.git@5de7a54aa4e5e2baadb0182dde554908b48b85c2" \
      "fastapi>=0.115,<1" \
      "uvicorn[standard]>=0.30,<1" \
      "python-multipart>=0.0.9" \
      "soundfile>=0.12" \
      "scipy>=1.11" \
      "librosa>=0.10" \
      "PyJWT[crypto]>=2.8,<3"

ENV ECHO_DATA_DIR=/data \
    ECHO_HOST=0.0.0.0 \
    ECHO_PORT=8787 \
    ECHO_DEVICE=auto \
    HF_HOME=/data/huggingface

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${ECHO_PORT}/api/health" || exit 1

WORKDIR /app/backend
CMD ["sh", "-c", "uvicorn app.main:app --host ${ECHO_HOST:-0.0.0.0} --port ${ECHO_PORT:-8787} --workers 1"]
