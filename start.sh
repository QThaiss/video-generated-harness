#!/usr/bin/env bash
set -e

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Không tìm thấy Node.js. Vui lòng cài Node.js LTS tại https://nodejs.org/"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "[Setup] Lần chạy đầu tiên: đang cài đặt dependencies (npm install)..."
  npm install
fi

URL="http://localhost:3456"
echo "[Harness UI] Đang mở trình duyệt tại $URL ..."
(
  sleep 2
  if command -v open >/dev/null 2>&1; then
    open "$URL"
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$URL" >/dev/null 2>&1 || true
  fi
) &

exec node server.js
