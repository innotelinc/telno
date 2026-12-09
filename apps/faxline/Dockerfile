# Faxline: the fax platform. Standard library only, no install step.
FROM node:24-bookworm-slim
# Rasterisation is ghostscript's job (server/raster.js), so a real inbound fax
# has a binary to call; the slim image ships none.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ghostscript \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY server ./server
COPY web ./web
ENV PORT=9010
EXPOSE 9010
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
