// Creates the local Python environment and installs the Chatterbox engine.
// Usage: bun run setup [--force]

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const venvDir = path.join(root, ".venv");
const venvPython = isWin
  ? path.join(venvDir, "Scripts", "python.exe")
  : path.join(venvDir, "bin", "python");
const force = process.argv.includes("--force");

function run(cmd, args, options = {}) {
  console.log(`\n> ${cmd} ${args.join(" ")}`);
  const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit", ...options });
  if (result.error) {
    console.error(result.error.message);
    return 1;
  }
  return result.status ?? 1;
}

function findPython() {
  const candidates = isWin
    ? [
        ["python", []],
        ["py", ["-3.12"]],
        ["py", ["-3.11"]],
        ["python3", []],
      ]
    : [
        ["python3", []],
        ["python3.12", []],
        ["python", []],
      ];
  for (const [cmd, prefix] of candidates) {
    const probe = spawnSync(cmd, [...prefix, "--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) continue;
    const version = `${probe.stdout || ""}${probe.stderr || ""}`.trim();
    console.log(`Found ${version}`);
    return { cmd, prefix };
  }
  return null;
}

function ensureVenv() {
  if (existsSync(venvPython)) return true;
  const python = findPython();
  if (!python) {
    console.error(
      "\nPython 3.10 to 3.12 was not found. Install Python 3.12 from https://www.python.org/downloads/ and run `bun run setup` again.",
    );
    return false;
  }
  const status = run(python.cmd, [...python.prefix, "-m", "venv", venvDir]);
  return status === 0 && existsSync(venvPython);
}

function hasSystemVcRuntime() {
  if (!isWin) return true;
  const sys32 = path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32");
  return ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"].every((name) =>
    existsSync(path.join(sys32, name)),
  );
}

function verifyEngine() {
  const code = [
    isWin
      ? "import os, sys, pathlib; _base = pathlib.Path(sys.prefix); _handles = [os.add_dll_directory(str(d)) for d in (_base / 'Scripts', _base) if d.is_dir()]"
      : "",
    "import torch, chatterbox, perth, librosa, fastapi, uvicorn, soundfile, scipy, multipart, jwt, cryptography",
    "from chatterbox.tts_turbo import ChatterboxTurboTTS",
    "print('Engine ready. Torch', torch.__version__)",
  ]
    .filter(Boolean)
    .join("; ");
  const result = spawnSync(venvPython, ["-c", code], { cwd: root, stdio: "inherit" });
  return result.status === 0;
}

if (!ensureVenv()) {
  console.error("\nCould not create the .venv environment.");
  process.exit(1);
}

if (!force && verifyEngine()) {
  console.log("\nChatterbox is already installed in .venv.");
  console.log("Run `bun run setup --force` if you want to reinstall it.");
  process.exit(0);
}

const steps = [
  ["Upgrade pip tools", ["-m", "pip", "install", "--upgrade", "pip", "setuptools<82", "wheel"]],
  ...(isWin && !hasSystemVcRuntime()
    ? [["Install Windows runtime libraries", ["-m", "pip", "install", "msvc-runtime"]]]
    : []),
  [
    "Install CPU PyTorch",
    process.platform === "darwin"
      ? ["-m", "pip", "install", "torch==2.6.0", "torchaudio==2.6.0"]
      : [
          "-m",
          "pip",
          "install",
          "torch==2.6.0",
          "torchaudio==2.6.0",
          "--index-url",
          "https://download.pytorch.org/whl/cpu",
        ],
  ],
  [
    "Install Chatterbox from GitHub",
    [
      "-m",
      "pip",
      "install",
      "chatterbox-tts @ git+https://github.com/resemble-ai/chatterbox.git",
      "setuptools<82",
    ],
  ],
  [
    "Install the web server",
    [
      "-m",
      "pip",
      "install",
      "fastapi",
      "uvicorn[standard]",
      "python-multipart",
      "soundfile",
      "scipy",
      "PyJWT[crypto]>=2.8,<3",
    ],
  ],
];

for (const [label, args] of steps) {
  console.log(`\n== ${label} ==`);
  if (run(venvPython, args) !== 0) {
    console.error(`\nSetup failed while trying to ${label.toLowerCase()}.`);
    console.error("Check your internet connection and run `bun run setup --force` to try again.");
    process.exit(1);
  }
}

console.log("\n== Verify installation ==");
if (!verifyEngine()) {
  console.error("\nThe engine did not import correctly. Run `bun run setup --force` to reinstall.");
  process.exit(1);
}

console.log("\nEngine setup is complete. Next: `bun run dev` to open the studio.");
