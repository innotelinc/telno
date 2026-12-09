# syntax=docker/dockerfile:1
#
# The Telno terminal console set: the family hub plus the T54W, HT802 and DP750
# consoles, supervised by scripts/start-all.mjs as one process.
#
# There are no npm dependencies — every console is plain ESM on the node
# standard library — so there is nothing to install and no lockfile to pin.
FROM node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# Coolify's generated container health check shells out to `curl`, falling back to
# `wget`; the slim base ships neither, so the container reported unhealthy while
# the console was serving 200s. curl is only needed for the probe.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*

COPY . .

# State that must outlive a container: the last real provisioning fetch per product.
# A path that exists in the image and is owned by `node` is what lets a named volume
# mounted here inherit that ownership, so the console can still write after a deploy.
RUN mkdir -p /app/.state && chown node:node /app/.state
ENV TELNO_STATE_DIR=/app/.state

# Fail the build on a syntax error instead of at deploy time.
RUN node --check scripts/start-all.mjs \
 && node --check scripts/supervisor.mjs \
 && node --check hub/server/index.mjs \
 && node --check server/index.mjs \
 && node --check ht802/server/index.mjs \
 && node --check dp750/server/index.mjs

# 8900 hub, 8787 T54W, 8909 DP750, 8899 HT802, 8898 HT802 provisioning
# (loopback-only unless published).
EXPOSE 8900 8787 8909 8899 8898

# Secrets are not in the image: .env and dp750/accounts.json are gitignored and
# bind-mounted at run time, so a rebuilt image never carries a phone password.
USER node

CMD ["node", "scripts/start-all.mjs"]
