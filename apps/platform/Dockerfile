# Telno — all-in-one telephony platform.
#
#   Asterisk  +  control API  +  public directory  in a single image.
#   One database, one process tree, one port to publish (plus SIP/RTP when
#   you actually terminate calls here).
#
#   Build:  docker build -t telno .
#   Run:    docker compose up -d

# The two base images are arguments so a network that cannot reach Docker Hub
# (a rate-limited or blocked registry) can still build from a mirror without
# editing this file, e.g.
#   NODE_IMAGE=mirror.gcr.io/library/node:24-bookworm-slim docker compose build
ARG NODE_IMAGE=node:24-bookworm-slim
ARG SWITCH_IMAGE=debian:bookworm

# ---------------------------------------------------------------- build -----
FROM ${NODE_IMAGE} AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY web ./web
# `npm run build` stages web/landing into the build output, so the marketing page
# ships in this image and the app serves it at /landing.
COPY scripts/build-landing.mjs ./scripts/
COPY deploy ./deploy
RUN npm run build

# --------------------------------------------------------------- switch -----
# Asterisk is built here, with its own pjproject, and the reason is a single
# constant: PJSIP_MAX_PKT_LEN.
#
# A distribution Asterisk links the distribution pjproject, which keeps that
# limit at pjproject's 4000-byte default. A browser's WebRTC INVITE — audio
# plus the video codec list Chrome offers — is 5-6 kB, so chan_pjsip drops it
# with "Rx buffer overflow (PJSIP_ERXOVERFLOW)" and the call never rings, even
# though registration and the WebSocket are perfectly healthy. Asterisk's
# bundled pjproject configuration raises the limit to 65535, and because the
# macro sizes packet buffers inside structs shared by the switch and pjproject,
# the two have to be compiled together. That is what this stage does.
#
# The base is glibc on purpose: Asterisk redirects libc allocators to its own
# debug ones with function-like macros, and musl re-declares calloc/free after
# those macros exist, so a musl build fails in its own headers.
FROM ${SWITCH_IMAGE} AS switch

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential autoconf automake libtool pkg-config \
      libssl-dev libedit-dev libxml2-dev libsqlite3-dev libjansson-dev \
      libsrtp2-dev libcap-dev uuid-dev \
      # spandsp is what makes fax possible at all: res_fax on its own has no
      # technology provider, so without res_fax_spandsp a fax call has nothing to
      # receive or transmit it — T.38 included.
      libspandsp-dev \
      curl ca-certificates xz-utils bzip2 python3 patch \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /src
ARG ASTERISK_VERSION=22-current
RUN curl -fsSL "https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-${ASTERISK_VERSION}.tar.gz" \
      | tar xz --strip-components=1

# Asterisk's compiler-flags menu carries BUILD_NATIVE, which adds -march=native
# whenever the build host supports it. A CI runner does; this i3-550 has no AVX
# at all, and the resulting binary dies of SIGILL on its first AVX instruction.
# Build for baseline x86-64 so one image runs on any of these hosts.
RUN ./configure --with-pjproject-bundled --with-jansson-bundled \
 && make menuselect.makeopts \
 && menuselect/menuselect --disable BUILD_NATIVE menuselect.makeopts \
 && make -j"$(nproc)" \
 && make install DESTDIR=/staging \
 # Asterisk builds with -g3; the debug info is most of the module size and is
 # of no use in the runtime image.
 && find /staging/usr/sbin /staging/usr/lib -type f \
      \( -name 'asterisk' -o -name '*.so' -o -name '*.so.*' \) \
      -exec strip --strip-unneeded {} +

# Ship the switch, not its sample configuration: ours is generated from the
# database on every boot.
RUN rm -rf /staging/etc/asterisk /staging/usr/share/doc /staging/usr/lib/systemd \
 && mkdir -p /staging/etc/asterisk

# --------------------------------------------------------- ghostscript -----
# 10.08.1 from the pinned release, not bookworm's 10.00.0. The fax path is
# tested against 10.08.1, and the distribution package is four minor releases
# behind it. The build stage keeps the compiler and the headers out of the
# shipped image; only the installed tree is copied over.
FROM ${NODE_IMAGE} AS ghostscript
ARG GS_URL=https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/gs10081/ghostscript-10.08.1.tar.xz
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential pkg-config ca-certificates curl xz-utils \
      libfontconfig1-dev libfreetype-dev libjpeg62-turbo-dev libpng-dev \
      libtiff-dev zlib1g-dev liblcms2-dev libjbig2dec0-dev libopenjp2-7-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL "$GS_URL" | tar xJ --strip-components=1 \
 && ./configure --prefix=/usr/local --disable-compile-inits --disable-cups --disable-gtk \
 && make -j"$(nproc)" \
 && make install DESTDIR=/gs \
 && rm -rf /gs/usr/local/share/doc /gs/usr/local/share/man

# -------------------------------------------------------------- runtime -----
FROM ${NODE_IMAGE} AS runtime

# supervisor runs both processes under one root; curl backs the health check;
# openssl mints the WSS certificate on first boot. The rest are the runtime
# libraries of the switch built above.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      supervisor curl openssl ca-certificates tzdata \
      libssl3 libedit2 libxml2 libsqlite3-0 libjansson4 libsrtp2-1 \
      libcap2 libuuid1 zlib1g \
      # res_fax_spandsp's runtime library, and the libraries ghostscript 10.08.1
      # links — the binary itself is built in the stage above. Ghostscript turns
      # a PDF, a picture or a typed page into the TIFF the fax engine transmits.
      # libtiff's tiff2pdf goes the other way for a received page: ghostscript
      # cannot read a TIFF, so without it an inbound fax has no viewable form.
      libspandsp2 \
      # Voicemail greetings are spoken, not recorded: espeak-ng is the offline
      # voice and sox normalises whatever a TTS endpoint returns to the 8 kHz
      # mono WAV Asterisk's voicemail plays.
      espeak-ng sox \
      libfontconfig1 libfreetype6 libjpeg62-turbo libpng16-16 libtiff6 \
      liblcms2-2 libjbig2dec0 libopenjp2-7 \
 && rm -rf /var/lib/apt/lists/* \
 # One unprivileged account owns the database, the switch configuration and the
 # spool. Nothing in this image needs root: every port it listens on is above
 # 1024 (8080 API, 8089 WSS, 5038 AMI, 5060/udp SIP, 10000+ RTP).
 && addgroup --system --gid 999 telno \
 && adduser --system --uid 999 --ingroup telno --home /data \
      --no-create-home --shell /usr/sbin/nologin telno

# The pinned ghostscript, and the linker cache entry its shared libraries need.
COPY --from=ghostscript /gs/usr/local /usr/local
RUN ldconfig

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    ASTERISK_CONFIG_DIR=/etc/asterisk \
    TELEPHONY_ENABLED=true \
    AMI_HOST=127.0.0.1 \
    AMI_PORT=5038 \
    AMI_USER=telno

# Runtime dependencies only: the UI is prebuilt static assets, so React, Vite
# and the rest of the build toolchain stay out of the image.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
# The stdio MCP servers are a client-facing path (`node /app/mcp/ai-numbers.js`),
# so the directory has to be in the image, not only in the repository.
COPY mcp ./mcp
COPY --from=build /app/web/dist ./web/dist
COPY scripts ./scripts
COPY --chmod=0755 docker/trace-arm.sh /usr/local/bin/trace-arm

# The base image is an argument, so a mirror or a pin can point it at an older
# Node. Fail the build with the reason instead of shipping an image that dies on
# its first import with "No such built-in module: node:sqlite".
RUN node scripts/check-node.mjs

COPY --from=switch /staging/usr/sbin/asterisk /usr/sbin/asterisk
# Asterisk's own shared objects (libasteriskpj, libasteriskssl) live beside the
# module directory, not inside it.
COPY --from=switch /staging/usr/lib/libasterisk* /usr/lib/
COPY --from=switch /staging/usr/lib/asterisk /usr/lib/asterisk
COPY --from=switch /staging/var/lib/asterisk /var/lib/asterisk
COPY docker/asterisk/ /etc/asterisk/
# Bundled hold music; entrypoint.sh seeds it into the shared data volume on boot.
COPY docker/moh/ /usr/share/telno/moh/
COPY docker/supervisord.conf /etc/supervisor/telno.conf
# The split roles: the control plane alone, and the switch alone.
COPY docker/supervisord.app.conf /etc/supervisor/telno-app.conf
COPY docker/supervisord.engine.conf /etc/supervisor/telno-engine.conf
COPY docker/entrypoint.sh /usr/local/bin/entrypoint

# A missing runtime library is a build failure, not a container that dies on
# boot with "error while loading shared libraries".
RUN set -e; \
    missing="$(ldd /usr/sbin/asterisk /usr/lib/asterisk/modules/*.so 2>/dev/null | grep 'not found' || true)"; \
    if [ -n "$missing" ]; then echo "unresolved libraries:"; echo "$missing"; exit 1; fi

RUN chmod +x /usr/local/bin/entrypoint \
 && mkdir -p /data /var/lib/asterisk /var/log/asterisk /var/spool/asterisk \
      /var/run/asterisk /var/lib/asterisk/keys \
 && chown -R telno:telno /etc/asterisk /var/lib/asterisk /var/log/asterisk \
      /var/spool/asterisk /var/run/asterisk /data \
 && chmod 750 /data

EXPOSE 8080
# 8089 is the browser softphone's secure WebSocket (chan_pjsip WSS).
# AMI, SIP and RTP are only published by compose when you need them.
EXPOSE 5038 8089 5060/udp 10000-10100/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/api/healthz >/dev/null || exit 1

# Everything below this line runs unprivileged, supervisor (PID 1) included.
# On a fresh volume this needs no preparation; an existing volume written by an
# older image has to change hands once, and the entrypoint says so with the
# exact command rather than failing obscurely.
USER telno

ENTRYPOINT ["/usr/local/bin/entrypoint"]
