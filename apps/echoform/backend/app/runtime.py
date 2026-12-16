"""Native runtime setup for Windows.

PyTorch's torchaudio and Chatterbox need the Microsoft Visual C++ runtime
DLLs. When those are not installed system-wide, `bun run setup` puts them in
the project's virtual environment through the `msvc-runtime` package. Python
3.8+ does not search PATH for ctypes loads, so this module registers the
environment folders as DLL directories before torch is imported.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

_DLL_HANDLES: list[object] = []


def configure_native_runtime() -> list[str]:
    if sys.platform != "win32":
        return []

    added: list[str] = []
    prefix = Path(sys.prefix)
    candidates = [prefix / "Scripts", prefix, prefix / "Library" / "bin"]
    for directory in candidates:
        if not directory.is_dir():
            continue
        text = str(directory)
        path_entries = os.environ.get("PATH", "").split(os.pathsep)
        if text not in path_entries:
            os.environ["PATH"] = text + os.pathsep + os.environ.get("PATH", "")
        if hasattr(os, "add_dll_directory"):
            try:
                # Keep the handle alive for the life of the process.
                _DLL_HANDLES.append(os.add_dll_directory(text))
                added.append(text)
            except OSError:
                pass
    return added
