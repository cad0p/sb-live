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
# bb builds server.ts into its own cache dir, so the server cannot read files next to
# itself at runtime: the page and the editor are embedded as string modules.
node -e '
const fs=require("fs"), p=process.argv[1];
const js=fs.readFileSync(p+"/public/editor.js","utf8"), html=fs.readFileSync(p+"/public/index.html","utf8"), sw=fs.readFileSync(p+"/web/sw.js","utf8");
fs.writeFileSync(p+"/vendor/assets.mjs", "export const EDITOR_JS = "+JSON.stringify(js)+";\nexport const INDEX_HTML = "+JSON.stringify(html)+";\nexport const SW_JS = "+JSON.stringify(sw)+";\n");
' "$HERE/bb-plugin"
ls -la "$HERE/bb-plugin/vendor/assets.mjs" "$HERE/bb-plugin/public/editor.js" "$HERE/bb-plugin/vendor/live-room.mjs"
