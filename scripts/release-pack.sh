#!/usr/bin/env bash
# Build and pack the two release artifacts for one SilverBullet tag.
#
# usage: scripts/release-pack.sh <sb-tag> [outdir=./dist]
#
# Output in <outdir>:
#   sb-live-client-sb<tag>-<sha8>.tar.gz   the patched SilverBullet client bundle
#   sb-live-sidecar-<sha8>.tar.gz          the sidecar with its production node_modules
#   SHA256SUMS                             the two digests, sha256sum format
#   RELEASE_NOTES.md                       the two digests, the source commit, and how to verify
#
# Both tars hold the SAME root directory, sb-live-<sha8>-sb<tag>/, and each holds
# only its half of it, so they extract into one tree:
#   sb-live-<sha8>-sb<tag>/client/    <- the client tar
#   sb-live-<sha8>-sb<tag>/sidecar/   <- the sidecar tar
# LICENSE, NOTICE and SOURCE_COMMIT are at that root in BOTH tars (same bytes, so
# the second extraction rewrites nothing), because a slice that holds one artifact
# should still be holding its notices.
#
# Reproducibility, and what "reproducible" excludes:
#   - the client bundle is built by scripts/build-client.sh, which installs from
#     patches/<tag>/package-lock.json (`npm ci`, never `npm install`) and takes the
#     version string from patches/<tag>/version.json. Given the same lock, the
#     builder and the SB tag tarball, the bundle is byte-identical.
#   - upstream's build stamps `cache-<Date.now()>` into client/service_worker.js to
#     bust the browser cache on every build. That one stamp is rewritten here to
#     `cache-sb<tag>-<sha8>`, which is the same thing the stamp is for (a new
#     release, a new cache name) and is a constant per release. Without it no two
#     builds of the same tag could agree.
#   - the tars carry sorted names, mtime 0, owner/group 0 and a gzipped
#     `-n` header, so the archive itself adds no variance.
#   - the sidecar's node_modules comes from sidecar/package-lock.json with
#     `npm ci --omit=dev`.
# Two runs of this script on this commit produce the same two sha256s; the release
# workflow runs it twice and compares them rather than trusting that paragraph.
set -euo pipefail
export LC_ALL=C
export TZ=UTC

SBTAG="${1:?usage: scripts/release-pack.sh <sb-tag> [outdir]}"
OUT="${2:-$(pwd)/dist}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"

COMMIT="$(git rev-parse HEAD)"
SHA8="$(git rev-parse --short=8 HEAD)"
ROOT="sb-live-$SHA8-sb$SBTAG"
BUNDLE_INPUTS="$HERE/patches/$SBTAG"
[ -f "$BUNDLE_INPUTS/package-lock.json" ] || { echo "release-pack: no $BUNDLE_INPUTS/package-lock.json" >&2; exit 1; }
[ -f "$BUNDLE_INPUTS/version.json" ] || { echo "release-pack: no $BUNDLE_INPUTS/version.json" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
STAGE="$WORK/stage"
mkdir -p "$STAGE/$ROOT/client" "$STAGE/$ROOT/sidecar" "$OUT"

echo "release-pack: sb tag $SBTAG, source $COMMIT, root $ROOT"

# --- the client: SilverBullet $SBTAG with patches/$SBTAG applied --------------
"$HERE/scripts/build-client.sh" "$SBTAG" "$WORK/sb"
bundle="$WORK/sb/silverbullet-$SBTAG/client_bundle/client"
[ -f "$bundle/.client/client.js" ] || { echo "release-pack: $bundle has no .client/client.js" >&2; exit 1; }

# The one non-deterministic byte in upstream's build: cache-<Date.now()>. Rewrite
# it to a per-release constant; refuse if the shape is not what we expect.
sw="$bundle/service_worker.js"
stamps="$(grep -oE 'cache-[0-9]{13}' "$sw" | sort -u || true)"
[ -n "$stamps" ] || { echo "release-pack: no cache-<epoch> stamp in $sw (upstream changed?); refusing to call this reproducible" >&2; exit 1; }
[ "$(printf '%s\n' "$stamps" | wc -l)" -eq 1 ] || { echo "release-pack: more than one cache stamp in $sw: $stamps" >&2; exit 1; }
sed -i "s/$stamps/cache-sb$SBTAG-$SHA8/g" "$sw"
grep -q "cache-sb$SBTAG-$SHA8" "$sw" || { echo "release-pack: the stamp rewrite did not take" >&2; exit 1; }

cp -a "$bundle/." "$STAGE/$ROOT/client/"
# Upstream's build also writes *.map beside every bundle. They are 11 of the
# 16 MB and the sidecar never serves one to a reader (a browser asks for it only
# with devtools open), so the published artifact leaves them out: the slice
# downloads 1.2 MB, not 4.2 MB, and no build of anyone's source ships with it.
find "$STAGE/$ROOT/client" -name '*.map' -delete

# --- the sidecar: server.mjs + its production node_modules --------------------
( cd "$HERE/sidecar" && npm ci --omit=dev --no-audit --no-fund >/dev/null )
cp -a "$HERE/sidecar/server.mjs" "$HERE/sidecar/package.json" "$HERE/sidecar/package-lock.json" "$STAGE/$ROOT/sidecar/"
cp -a "$HERE/sidecar/node_modules" "$STAGE/$ROOT/sidecar/node_modules"

# --- the notices both tars carry ---------------------------------------------
printf '%s\n' "$COMMIT" > "$STAGE/$ROOT/SOURCE_COMMIT"
cp "$HERE/LICENSE" "$HERE/NOTICE" "$STAGE/$ROOT/"

pack() { # pack <name> <members...>
  local name="$1"; shift
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --format=gnu \
      -C "$STAGE" -cf - "$@" | gzip -9n > "$OUT/$name"
  echo "  $name  $(sha256sum "$OUT/$name" | cut -d' ' -f1)  $(stat -c %s "$OUT/$name") bytes"
}

CLIENT_TAR="sb-live-client-sb$SBTAG-$SHA8.tar.gz"
SIDECAR_TAR="sb-live-sidecar-$SHA8.tar.gz"

echo "release-pack: packing"
pack "$CLIENT_TAR" "$ROOT/client" "$ROOT/LICENSE" "$ROOT/NOTICE" "$ROOT/SOURCE_COMMIT"
pack "$SIDECAR_TAR" "$ROOT/sidecar" "$ROOT/LICENSE" "$ROOT/NOTICE" "$ROOT/SOURCE_COMMIT"

( cd "$OUT" && sha256sum "$CLIENT_TAR" "$SIDECAR_TAR" > SHA256SUMS )

C_SHA="$(sha256sum "$OUT/$CLIENT_TAR" | cut -d' ' -f1)"
S_SHA="$(sha256sum "$OUT/$SIDECAR_TAR" | cut -d' ' -f1)"

# The notes are a quoted heredoc with @PLACEHOLDER@ tokens: backticks and $
# inside an unquoted heredoc are command substitution, and this file is mostly
# backticks. Substituted in one pass, after the digests are known.
cat > "$OUT/RELEASE_NOTES.md.in" <<'NOTES'
sb-live for SilverBullet @SBTAG@, built from @COMMIT@.

Two artifacts, both pure JavaScript, so one tarball serves amd64 and arm64:

| artifact | what it is | sha256 |
|---|---|---|
| `@CLIENT_TAR@` | SilverBullet @SBTAG@'s client, rebuilt with `patches/@SBTAG@` applied (live co-editing: one Yjs doc per open page, remote cursors, presence) | `@C_SHA@` |
| `@SIDECAR_TAR@` | the sidecar server: `server.mjs` + its production `node_modules` (yjs, y-protocols, lib0, ws, fast-diff) | `@S_SHA@` |

Both extract into the same directory, `@ROOT@/`, so one tree holds `client/` and
`sidecar/`; each tar also carries `LICENSE`, `NOTICE` and `SOURCE_COMMIT`
(`@COMMIT@`).

Verify before you run either:

```sh
sha256sum -c SHA256SUMS
```

Built reproducibly: `.github/workflows/release.yml` builds this tag twice on a
pinned Node and refuses to publish unless the two builds agree, byte for byte.
The one byte upstream leaves to the clock (`cache-<Date.now()>` in the built
service worker) is rewritten to `cache-sb@SBTAG@-@SHA8@`; `scripts/release-pack.sh`
says why.

Run it: `node sidecar/server.mjs` with `LIVE_UPSTREAM`, `LIVE_SPACE`,
`LIVE_BUNDLE` (the `client` directory above) and `LIVE_STATE` set; see the
README. Licence: MIT (`LICENSE`); SilverBullet's own MIT notice and the
third-party licences are in `NOTICE`.
NOTES

sed -e "s|@SBTAG@|$SBTAG|g" \
    -e "s|@COMMIT@|$COMMIT|g" \
    -e "s|@ROOT@|$ROOT|g" \
    -e "s|@SHA8@|$SHA8|g" \
    -e "s|@CLIENT_TAR@|$CLIENT_TAR|g" \
    -e "s|@SIDECAR_TAR@|$SIDECAR_TAR|g" \
    -e "s|@C_SHA@|$C_SHA|g" \
    -e "s|@S_SHA@|$S_SHA|g" \
    "$OUT/RELEASE_NOTES.md.in" > "$OUT/RELEASE_NOTES.md"
rm -f "$OUT/RELEASE_NOTES.md.in"

echo "release-pack: wrote $OUT/SHA256SUMS and $OUT/RELEASE_NOTES.md"
