#!/bin/sh
# Baut "Shadow Client Entfernen.exe" (auch unter Linux). Braucht zig, z. B. mit: pip install ziglang
# Aufruf: sh bauen.sh [Zieldatei]      ZIG="python -m ziglang" wählt ein anderes zig
cd "$(dirname "$0")" || exit 1
${ZIG:-zig} cc -target x86_64-windows-gnu -Os -s -Wall -Wextra -Wno-missing-field-initializers -Wl,--subsystem,windows -o "${1:-Shadow Client Entfernen.exe}" entfernen.c entfernen.rc -lole32 -lshell32 -ladvapi32 -luser32 -luuid
