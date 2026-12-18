#!/usr/bin/env bash
# Build x369 with xtool and install it on the iPhone plugged into this computer.
# Extra arguments go to `xtool dev` (for example: scripts/xtool-dev.sh build).
# Setup steps: docs/XTOOL.md.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v xtool >/dev/null || { echo "xtool is not installed. See docs/XTOOL.md." >&2; exit 1; }

# The app reads its UI strings from Localizations.zlib in the app bundle.
# Xcode makes it in a build phase; for xtool we make it here.
mkdir -p build/xtool
python3 -B scripts/compress_localizations.py \
  --input bitchat/Localizable.xcstrings \
  --zlib-out build/xtool/Localizations.zlib

exec xtool dev "$@"
