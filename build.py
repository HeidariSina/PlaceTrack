"""Build PlaceTrack into ./bin and keep your data (same layout as Jarvis).

Usage:  python build.py
Close PlaceTrack first. Only bin/PlaceTrack.exe (and the README) are replaced: the data lives in data/
next to bin/ and is never touched by a build.
Written by Claude (Anthropic).
"""

import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
RUST = os.path.join(ROOT, "src", "rust")
OUT = os.path.join(ROOT, "bin")
EXE = os.path.join(OUT, "PlaceTrack.exe")
DOCS = (os.path.join(ROOT, "README.md"),)


def cargo():
    found = shutil.which("cargo") or os.path.join(os.path.expanduser("~"), ".cargo", "bin", "cargo.exe")
    if not os.path.exists(found):
        sys.exit("Rust isn't installed (cargo not found). Install it with: winget install Rustlang.Rustup")
    return found


def running():
    """bin/PlaceTrack.exe is in use (a running exe can't be opened for writing)."""
    if not os.path.exists(EXE):
        return False
    try:
        with open(EXE, "ab"):
            return False
    except PermissionError:
        return True


def main():
    if running():
        sys.exit("PlaceTrack is running. Close it first, then run build.py again.")
    subprocess.run([cargo(), "build", "--release"], cwd=RUST, check=True)
    os.makedirs(OUT, exist_ok=True)
    shutil.copy2(os.path.join(RUST, "target", "release", "placetrack.exe"), EXE)
    for doc in DOCS:
        if os.path.exists(doc):
            shutil.copy2(doc, OUT)
    print("Done: bin\\PlaceTrack.exe")


if __name__ == "__main__":
    main()
