#!/usr/bin/env bash
# (Re)start the local A2 harness (bb plugin host stand-in) on :3490, scratch dir /data/tmp/sb-live/a2local.
systemctl --user stop pc-sblive-a2h 2>/dev/null; systemctl --user reset-failed pc-sblive-a2h 2>/dev/null
systemd-run --user --unit=pc-sblive-a2h --collect --property=RuntimeMaxSec=172800 \
  --working-directory=/home/pier/personal/github/sb-live/bb-plugin/test \
  --setenv=PORT=3490 --setenv=PLUGIN_DIR=/data/tmp/sb-live/a2local \
  "$(command -v node)" harness.mjs >/dev/null 2>&1
for i in $(seq 30); do curl -sf -o /dev/null http://127.0.0.1:3490/api/v1/plugins/sb-live/http/me && exit 0; sleep 0.2; done; exit 1
