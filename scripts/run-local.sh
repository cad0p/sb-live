#!/usr/bin/env bash
# Run the prototype locally: stock SilverBullet on :3460, sb-live sidecar on :3470.
# usage: SB_BIN=/path/to/silverbullet SPACE=/path/to/scratch-space BUNDLE=... STATE=... scripts/run-local.sh
# Both run as bounded systemd --user units (48 h). Open http://127.0.0.1:3470/
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
: "${SB_BIN:?path to the stock silverbullet binary}" "${SPACE:?scratch space folder}" "${BUNDLE:?patched client_bundle/client}" "${STATE:?sidecar state dir}"
systemctl --user stop pc-sblive-sb.service pc-sblive-sidecar.service 2>/dev/null || true
systemctl --user reset-failed pc-sblive-sb.service pc-sblive-sidecar.service 2>/dev/null || true
systemd-run --user --unit=pc-sblive-sb --collect --property=RuntimeMaxSec=172800 \
  --setenv=SB_DISABLE_SERVICE_WORKER=1 \
  "$SB_BIN" --single -L 127.0.0.1 -p 3460 "$SPACE"
systemd-run --user --unit=pc-sblive-sidecar --collect --property=RuntimeMaxSec=172800 \
  --working-directory="$HERE/sidecar" \
  --setenv=LIVE_PORT=3470 --setenv=LIVE_UPSTREAM=http://127.0.0.1:3460 \
  --setenv=LIVE_SPACE="$SPACE" --setenv=LIVE_BUNDLE="$BUNDLE" --setenv=LIVE_STATE="$STATE" \
  "$(command -v node)" server.mjs
sleep 2
curl -s http://127.0.0.1:3470/.live/info; echo
