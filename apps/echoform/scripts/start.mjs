// Production runner: serves the built interface and API from one server.
// Usage: bun run build && bun run start

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const backendDir = path.join(root, "backend");
const venvPython = isWin
  ? path.join(root, ".venv", "Scripts", "python.exe")
  : path.join(root, ".venv", "bin", "python");
const indexHtml = path.join(root, "frontend", "dist", "index.html");

if (!existsSync(venvPython)) {
  console.error("The Python environment is missing. Run `bun run setup` first.");
  process.exit(1);
}
if (!existsSync(indexHtml)) {
  console.error("The interface is not built yet. Run `bun run build` first.");
  process.exit(1);
}

let stopping = false;
const child = spawn(
  venvPython,
  ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8787"],
  {
    cwd: backendDir,
    stdio: "inherit",
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
  },
);

function stop() {
  if (stopping) return;
  stopping = true;
  if (child.exitCode === null && child.pid) {
    if (isWin) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  }
  process.exit(0);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
child.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
child.on("exit", (code) => {
  if (!stopping) process.exit(code ?? 1);
});

for (let attempt = 0; attempt < 60; attempt += 1) {
  if (child.exitCode !== null) break;
  try {
    const response = await fetch("http://127.0.0.1:8787/api/health");
    if (response.ok) {
      console.log("\nEchoform is ready at http://127.0.0.1:8787");
      console.log("Press Ctrl+C to stop.\n");
      break;
    }
  } catch {
    // The server is still starting.
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}
