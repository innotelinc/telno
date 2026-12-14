# Faxline: the fax platform. The app is standard library only; ghostscript is
# the one system tool, and it is what turns an uploaded PDF into the page
# images the viewer and the exported fax show.
#
# Ghostscript is built from a pinned release instead of the distribution
# package: bookworm ships 10.00.0, and 10.08.1 is the version this product is
# tested against. The build stage keeps the compiler and the headers out of the
# shipped image; only the installed tree is copied over.
FROM node:24-bookworm-slim AS ghostscript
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

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
# The libraries the installed ghostscript links, and nothing that compiles.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libfontconfig1 libfreetype6 libjpeg62-turbo libpng16-16 libtiff6 \
      zlib1g liblcms2-2 libjbig2dec0 libopenjp2-7 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=ghostscript /gs/usr/local /usr/local
RUN ldconfig
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY server ./server
COPY web ./web
ENV PORT=9010
EXPOSE 9010
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
