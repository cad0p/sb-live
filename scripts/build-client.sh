#!/usr/bin/env bash
# Build the patched SilverBullet client bundle for a tag.
# usage: scripts/build-client.sh [tag=2.12.1] [workdir=./work]
# Output: <workdir>/silverbullet-<tag>/client_bundle/client (point LIVE_BUNDLE at it).
set -euo pipefail
TAG="${1:-2.12.1}"
WORK="${2:-$(pwd)/work}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$WORK"
cd "$WORK"
if [ ! -d "silverbullet-$TAG" ]; then
  curl -fsSL "https://github.com/silverbulletmd/silverbullet/archive/refs/tags/$TAG.tar.gz" | tar xz
  cd "silverbullet-$TAG"
  for p in "$HERE/patches/$TAG"/*.patch; do patch -p1 < "$p"; done
else
  cd "silverbullet-$TAG"
fi
# version.json is generated from git upstream; the tarball has no .git.
# The served client must report the server's exact version string.
[ -f version.json ] || echo "{ \"version\": \"${SB_VERSION:-$TAG}\" }" > version.json
npm ci --no-audit --no-fund
npm install --no-audit --no-fund yjs y-protocols y-codemirror.next lib0 y-websocket
npx tsx build/build_client.ts
echo "bundle: $(pwd)/client_bundle/client"
