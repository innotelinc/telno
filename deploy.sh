#!/usr/bin/env bash
#
# Build and start SCIF from a fresh clone.
#
#   ./deploy.sh                              # local only (no public origin)
#   ./deploy.sh https://scif.innotel.tech    # also allow that browser origin
#
set -euo pipefail
cd "$(dirname "$0")"

PUBLIC_ORIGIN="${1:-}"

if [ ! -f .env ]; then
  echo "==> creating .env with fresh secrets"
  cp .env.example .env
  node -e '
    const fs = require("fs"), crypto = require("crypto");
    let t = fs.readFileSync(".env", "utf8");
    const set = (k, v) => {
      const re = new RegExp("^" + k + "=.*$", "m");
      t = re.test(t) ? t.replace(re, k + "=" + v) : t + "\n" + k + "=" + v;
    };
    set("POSTGRES_PASSWORD", crypto.randomBytes(24).toString("hex"));
    set("SCIF_JWT_SECRET", crypto.randomBytes(32).toString("hex"));
    fs.writeFileSync(".env", t);
  '
fi

# The browser sends Origin on same-origin POSTs, and the API rejects unknown
# origins, so the public hostname has to be listed explicitly.
if [ -n "$PUBLIC_ORIGIN" ]; then
  node -e '
    const fs = require("fs");
    const origin = process.argv[1].replace(/\/$/, "");
    let t = fs.readFileSync(".env", "utf8");
    const m = t.match(/^APP_ORIGINS=(.*)$/m);
    const list = (m ? m[1] : "").split(",").map(s => s.trim()).filter(Boolean);
    if (!list.includes(origin)) {
      list.push(origin);
      const value = "APP_ORIGINS=" + list.join(",");
      t = m ? t.replace(/^APP_ORIGINS=.*$/m, value) : t + "\n" + value + "\n";
      fs.writeFileSync(".env", t);
      console.log("==> allowed origin " + origin);
    }
  ' "$PUBLIC_ORIGIN"
fi

echo "==> installing dependencies"
npm ci --no-audit --no-fund

echo "==> building the web client (same-origin API at /api/v1)"
VITE_API_BASE_URL="${VITE_API_BASE_URL:-/api/v1}" npm run build

echo "==> starting the stack"
docker compose up -d --build

set -a; . ./.env; set +a
WEB_PORT="${WEB_HOST_PORT:-18081}"

echo "==> waiting for http://127.0.0.1:${WEB_PORT}/healthz"
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${WEB_PORT}/healthz" >/dev/null 2>&1; then
    echo "SCIF is up on port ${WEB_PORT} — sign in or create an account"
    exit 0
  fi
  sleep 2
done

echo "timed out waiting for the stack; run: docker compose logs" >&2
exit 1
