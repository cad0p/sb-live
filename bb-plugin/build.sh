#!/usr/bin/env bash
# Rebuild the two prebundled artifacts the bb plugin ships (no npm install on the slice):
#   bb-plugin/public/editor.js     browser: CodeMirror 6 + Markdown + Yjs + y-websocket + y-codemirror.next
#   bb-plugin/vendor/live-room.mjs server: core/live-room.mjs with yjs, y-protocols, lib0, fast-diff inlined
# usage: bb-plugin/build.sh <dir with those npm packages + esbuild installed>
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"; B="${1:?build dir with node_modules}"
cp "$HERE/bb-plugin/web/editor.mjs" "$B/editor.mjs"; cp "$HERE/core/live-room.mjs" "$B/live-room.mjs"
cd "$B"
npx esbuild editor.mjs --bundle --format=esm --minify --target=es2022 --outfile="$HERE/bb-plugin/public/editor.js" --legal-comments=none
npx esbuild live-room.mjs --bundle --format=esm --platform=node --target=node20 --outfile="$HERE/bb-plugin/vendor/live-room.mjs" --legal-comments=none
ls -la "$HERE/bb-plugin/public/editor.js" "$HERE/bb-plugin/vendor/live-room.mjs"
