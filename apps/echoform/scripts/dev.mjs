// Development runner: FastAPI on 8787 and Vite on 5173.
// Usage: bun run dev

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const backendDir = path.join(root, "backend");
const frontendDir = path.join(root, "frontend");
const venvPython = isWin
  ? path.join(root, ".venv", "Scripts", "python.exe")
  : path.join(root, ".venv", "bin", "python");
const bun = process.execPath;

if (!existsSync(venvPython)) {
  console.error("The Python environment is missing. Run `bun run setup` first.");
  process.exit(1);
}
if (!existsSync(path.join(frontendDir, "node_modules"))) {
  console.error("The frontend packages are missing. Run `bun install` in the project root or in frontend/.");
  process.exit(1);
}

const children = [];
let shuttingDown = false;

function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  if (isWin && child.pid) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
}

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) stopChild(child);
  process.exit(code);
}

function launch(label, cmd, args, cwd) {
  const child = spawn(cmd, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
  });
  child.on("error", (error) => {
    console.error(`[${label}] ${error.message}`);
    shutdown(1);
  });
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(`\n[${label}] stopped (${signal ?? code}).`);
    shutdown(code && code > 0 ? code : 1);
  });
  children.push(child);
  return child;
}

async function waitForHealth(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shuttingDown) return false;
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      // The server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

console.log("Starting Echoform in development mode...\n");
launch(
  "api",
  venvPython,
  ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8787"],
  backendDir,
);

const healthy = await waitForHealth("http://127.0.0.1:8787/api/health", 30_000);
if (!healthy) {
  console.error("The API did not answer on http://127.0.0.1:8787.");
  console.error("Is port 8787 already in use by another copy of Echoform?");
  shutdown(1);
}

launch("web", bun, ["x", "vite", "--host", "127.0.0.1", "--port", "5173"], frontendDir);

await waitForHealth("http://127.0.0.1:5173/", 30_000);

console.log("\nEchoform is ready.");
console.log("  Studio:   http://127.0.0.1:5173");
console.log("  API:      http://127.0.0.1:8787/api/system");
console.log("Press Ctrl+C to stop both servers.\n");
