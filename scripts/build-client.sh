#!/usr/bin/env bash
# Build the patched SilverBullet client bundle for a tag.
# usage: scripts/build-client.sh [tag=2.12.1] [workdir=./work]
#        scripts/build-client.sh --relock [tag=2.12.1] [workdir=./work]
# Output: <workdir>/silverbullet-<tag>/client_bundle/client (point LIVE_BUNDLE at it).
#
# The two build inputs that are not in the tarball live in patches/<tag>/ and are
# placed here, never resolved at build time:
#   package-lock.json — the install is `npm ci` against it, never `npm install`.
#     The patch adds yjs/y-protocols/y-codemirror.next/lib0/y-websocket to
#     package.json, so the tag's own lock is out of sync and `npm ci` refuses it,
#     and an `npm install` on top resolves those ranges afresh: two builders, two
#     dependency trees, two bundles. --relock is the one step allowed to resolve a
#     version, and it writes the lock back so the change lands in one commit.
#   version.json — the string the tag's own binaries report, which the served
#     client must match; generating it as the bare tag makes SilverBullet treat the
#     client and the server as different versions.
# Everything but the service worker is then byte-reproducible: build_client.ts
# stamps `cache-<Date.now()>` into the worker on purpose (upstream, cache busting),
# so that one file changes on every build.
set -euo pipefail
RELOCK=false
if [ "${1:-}" = "--relock" ]; then RELOCK=true; shift; fi
TAG="${1:-2.12.1}"
WORK="${2:-$(pwd)/work}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
PINNED="$HERE/patches/$TAG"
LOCK="$PINNED/package-lock.json"
mkdir -p "$WORK"
cd "$WORK"
if [ ! -d "silverbullet-$TAG" ]; then
  curl -fsSL "https://github.com/silverbulletmd/silverbullet/archive/refs/tags/$TAG.tar.gz" | tar xz
  cd "silverbullet-$TAG"
  for p in "$PINNED"/*.patch; do patch -p1 < "$p"; done
else
  cd "silverbullet-$TAG"
fi
if [ -f "$PINNED/version.json" ]; then
  cp "$PINNED/version.json" version.json
else
  echo "sb-live: no $PINNED/version.json — the tag's binaries report one and the client must too." >&2
  echo "  Write { \"version\": \"<what \\`silverbullet --version\\` prints>\" } there and commit it." >&2
  exit 1
fi
if $RELOCK; then
  npm install --package-lock-only --no-audit --no-fund
  cp package-lock.json "$LOCK"
  echo "lock: $LOCK (commit it with the package.json change that needed it)"
  exit 0
fi
if [ ! -f "$LOCK" ]; then
  echo "sb-live: patches/$TAG/package-lock.json is missing — run" >&2
  echo "  scripts/build-client.sh --relock $TAG $WORK" >&2
  echo "and commit the lock it writes" >&2
  exit 1
fi
cp "$LOCK" package-lock.json
npm ci --no-audit --no-fund
npx tsx build/build_client.ts
echo "bundle: $(pwd)/client_bundle/client"
