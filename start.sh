#!/data/user/0/ai.antigem/files/usr/bin/bash

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$PREFIX/bin:$PATH"

# Prevent Android from sleeping Termux when screen is turned off
if command -v termux-wake-lock >/dev/null 2>&1; then
    echo "🔒 Enabling wake-lock (keeps server running when screen is off)..."
    termux-wake-lock
fi

PYTHON_BIN="python3"
if ! command -v python3 >/dev/null 2>&1; then
    PYTHON_BIN="python"
fi

cd "$DIR"
exec "$PYTHON_BIN" server.py
