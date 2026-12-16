FROM python:3.11-slim

# Chatterbox's dependencies include git-hosted packages, audio codecs and a
# native compiler for a few wheels. libgomp1 is needed by CPU PyTorch.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git ffmpeg libsndfile1 libgomp1 build-essential curl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt ./

# Install the CPU-only PyTorch wheels first. The default PyPI wheel bundles
# CUDA libraries that this service never uses on a CPU host, and that turns the
# image into several extra gigabytes that have to be shipped to the deployment
# host.
RUN pip install --no-cache-dir \
      --index-url https://download.pytorch.org/whl/cpu \
      "torch==2.6.0" "torchaudio==2.6.0" \
 && pip install --no-cache-dir \
      --extra-index-url https://download.pytorch.org/whl/cpu \
      -r requirements.txt

COPY app.py ./

# Nano runs on CPU; switch to turbo or multilingual on a GPU host with
# CHATTERBOX_MODEL and CHATTERBOX_DEVICE. Bind loopback by default because the
# platform talks to it on the same host. A cross-host deployment binds
# 0.0.0.0 and sets CHATTERBOX_API_KEY.
ENV CHATTERBOX_MODEL=nano \
    CHATTERBOX_DEVICE=auto \
    CHATTERBOX_HOST=127.0.0.1 \
    CHATTERBOX_PORT=8060 \
    CHATTERBOX_PRELOAD=false

EXPOSE 8060
CMD ["sh", "-c", "uvicorn app:app --host ${CHATTERBOX_HOST:-127.0.0.1} --port ${CHATTERBOX_PORT:-8060} --workers 1"]
