# sb-live

Google-Docs-style live co-editing for [SilverBullet](https://github.com/silverbulletmd/silverbullet): live keystrokes, remote cursors and selections with names and colours, presence, no lost characters, and offline edits that merge on reconnect. The `.md` file on disk stays canonical.

Status: prototype (2026-12-18), built and measured against SilverBullet **2.12.1**. It is not a fork. It is two things:

- `patches/<tag>/` is a patch series against a SilverBullet release tag, client only. It adds `client/live/live.ts`: a Yjs doc per open page, bound to SilverBullet's own CodeMirror editor through `y-codemirror.next`, plus awareness (cursors, name labels, a presence pill). It hooks `content_manager.ts` and `codemirror/editor_state.ts`: while a page is live, SilverBullet's own save and external-patch paths stand down.
- `sidecar/` is a small Node server that sits in front of the **stock** SilverBullet binary:
  - it proxies everything to SilverBullet, including SSE `/.events`;
  - it serves the patched client bundle for `/.client/*` and `/service_worker.js`;
  - it hosts one y-websocket room per page at `/.live/ws/<page>`.
  
  While a page is live, the sidecar holds its Y.Doc and is the only writer of its `.md`. It writes atomically, debounced 300 ms. A write to the file by anyone else (an agent, git, the SilverBullet API) is diffed into the doc and merges with live typing. Room state persists under `LIVE_STATE`, so a client that was offline across a sidecar restart still merges cleanly.

Auth: a websocket is admitted only if SilverBullet itself answers `rw` for that page with the caller's cookie (`GET /.fs/<page>.md`, `X-Get-Meta`). Behind an auth proxy (oauth2-proxy), the proxy authenticates first.

## Run it locally

```sh
scripts/build-client.sh 2.12.1 ./work          # fetch tag, apply patches, npm ci, build bundle
(cd sidecar && npm ci)
SB_BIN=/path/to/silverbullet SPACE=/path/to/scratch-space \
BUNDLE=$PWD/work/silverbullet-2.12.1/client_bundle/client STATE=/path/to/state \
  scripts/run-local.sh
```

Open `http://127.0.0.1:3470/` in two windows; for separate identities use separate browser profiles. Click your own avatar in the presence pill to rename yourself.

The build installs from `patches/<tag>/package-lock.json` with `npm ci` and takes the client's version string from `patches/<tag>/version.json`, because the patch changes `package.json` and neither input is in the upstream tarball. Both are pinned so that the bundle is reproducible; after a `package.json` change run `scripts/build-client.sh --relock` and commit the lock it writes. The service worker is the one file upstream's `build/build_client.ts` stamps with `cache-<Date.now()>` on purpose (cache busting); `scripts/release-pack.sh` rewrites that one stamp to `cache-sb<tag>-<commit>` so a release is reproducible, and says why.

## Releases, and how a slice pins them

Every release is two tarballs, built from a tag by `.github/workflows/release.yml`:

| artifact | what it is |
|---|---|
| `sb-live-client-sb<silverbullet-tag>-<commit>.tar.gz` | SilverBullet's client at that tag, rebuilt with `patches/<tag>` applied |
| `sb-live-sidecar-<commit>.tar.gz` | `sidecar/server.mjs` with its production `node_modules` |

Both hold the same root directory (`sb-live-<commit>-sb<tag>/`), so extracting both yields one tree with `client/` and `sidecar/` beside each other; both carry `LICENSE`, `NOTICE` and `SOURCE_COMMIT`. They are pure JavaScript, so one tarball serves amd64 and arm64.

A consumer pins each artifact twice over: the **URL** carries the release tag, and the download is **sha256-checked** against the digest published in the release notes, before anything is extracted or run. Nothing in a tag URL is trusted to be what it was yesterday: a rotated or deleted release, a substituted asset, or an edited one fails the digest and aborts the install. That is the same shape SilverBullet's own release is pinned by.

The build is reproducible, and the workflow checks it rather than claiming it: it builds the tag twice on a pinned Node and refuses to publish unless the two builds are byte-identical. To reproduce by hand, on the same Node:

```sh
git checkout <the release commit>
scripts/release-pack.sh 2.12.1 ./dist
sha256sum -c dist/SHA256SUMS    # the digests in the release notes
```

## Measured (2.12.1, three isolated browser contexts, local)

- Keystroke to remote screen: p50 2.0 ms and p95 6.6 ms with 2 tabs; p50 about 5.5 ms and p95 35–50 ms with 3 tabs (background tabs are throttled).
- 3 writers typing at the same position on the same line, 20 characters each: 60 of 60 characters landed, every tab ended with the same text, and the disk matched.
- One client offline while another typed, then reconnect: reconnected in 0.02 s and kept both edits.
- An external disk write during typing merged.

Drivers are in `tests/` (CDP against a Chromium on :9333; they are lab scripts, not a test suite).

## v1 limits

- Offline persistence:
  - The bb plugin (A2) keeps each page's Y.Doc in IndexedDB (y-indexeddb). Edits made while offline survive a closed tab and merge when the tab reopens online.
  - If the server lost its room state, a room epoch (`GET /room`, `?epoch=` on the socket, close code 4409) makes the client rebase its edits as a text diff instead of a raw Yjs merge, so nothing is duplicated.
  - Tested in `bb-plugin/test/t_idb.py`.
  - The SilverBullet client patch does not have this yet: if its tab is reloaded while offline, the unsynced edits are lost.
  - Reopening a page while the server is unreachable needs an app-shell cache, which neither has yet.
- SilverBullet's service worker is disabled (`SB_DISABLE_SERVICE_WORKER=1`), which is online mode.
- Page rename or delete while the page is live, and multi-user (accounts) mode, are not tested yet.
- Undo uses the Yjs undo manager, so it only undoes your own edits.

## Licence

MIT: `LICENSE`. sb-live is not a fork of SilverBullet; it is a patch series against a SilverBullet release plus a sidecar, so SilverBullet's MIT notice (Copyright 2022, Zef Hemel) is reproduced in `NOTICE` along with the licences of the sidecar's dependencies. The client artifact also carries upstream's own `LICENSE.md` at `client/.client/LICENSE.md`, as its build writes it.
