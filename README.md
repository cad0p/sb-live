# sb-live

Google-Docs-style live co-editing for [SilverBullet](https://github.com/silverbulletmd/silverbullet): live keystrokes, remote cursors and selections with names and colours, presence, no lost characters, and offline edits that merge on reconnect. The `.md` file on disk stays canonical.

Status: prototype (2026-12-18), built and measured against SilverBullet **2.12.1**. It is not a fork. It is two things:

- `patches/<tag>/` is a patch series against a SilverBullet release tag, client only. It adds `client/live/live.ts`: a Yjs doc per open page, bound to SilverBullet's own CodeMirror editor through `y-codemirror.next`, plus awareness (cursors, name labels, a presence pill). It hooks `content_manager.ts` and `codemirror/editor_state.ts`: while a page is live, SilverBullet's own save and external-patch paths stand down. The presence pill also has a **Blame** toggle (on by default): it fetches `/.live/blame/<page>` when the page or its text changes and marks agent-written lines with a soft violet tint and a left marker (tooltip `written by your agent`); every known line carries its author in the line's tooltip (`written by <alias>`). The map is never written into the `.md`.
- `sidecar/` is a small Node server that sits in front of the **stock** SilverBullet binary:
  - it proxies everything to SilverBullet, including SSE `/.events`;
  - it serves the patched client bundle for `/.client/*` and `/service_worker.js`;
  - it hosts one y-websocket room per page at `/.live/ws/<page>`.
  
  While a page is live, the sidecar holds its Y.Doc and is the only writer of its `.md`. It writes atomically, debounced 300 ms. A write to the file by anyone else (an agent, git, the SilverBullet API) is diffed into the doc and merges with live typing. Room state persists under `LIVE_STATE`, so a client that was offline across a sidecar restart still merges cleanly.
  - **Agent cursor**: when a disk merge changes the live text, the sidecar adds a synthetic awareness peer named `your agent` (colour `#7c3aed`) with its caret/selection on the first changed range, and removes it 2.5 s after the last such write (`LIVE_AGENT_HOLD_MS`). It is shown by any open editor through the same y-codemirror awareness rendering as a person's cursor; with nobody connected nothing is set. A client that joins while the hold is active receives it in the initial awareness state.
  - **Line authorship (blame)**: the sidecar keeps a per-line author map beside the room snapshot (`LIVE_STATE/<hash>.blame.json`, never in the `.md`; the room snapshot and the blame map are both replaced by tmp+rename, so a backup walking `LIVE_STATE` sees complete files): a Yjs update from a connection takes that connection's gate username (the `X-Forwarded-Preferred-Username` / `X-Forwarded-User` / `X-Forwarded-Email` header on its websocket upgrade), a disk merge takes `agent`, and lines present before any tracked change are `null`. At each applied change old and new line arrays are aligned with an LCS; lines that survive unchanged keep their author, new or changed lines take the change's author. `GET /.live/blame/<page>` answers `{"version":1,"page":"<page>","authors":[<username>|"agent"|null, ...]}`, one entry per line as `split("\n")` counts them.

Auth: a websocket, and `GET /.live/blame/<page>`, are admitted only if SilverBullet itself answers `rw` for that page with the caller's cookie (`GET /.fs/<page>.md`, `X-Get-Meta`). Behind an auth proxy (oauth2-proxy), the proxy authenticates first and sets the username header. The blame map names gate usernames, so it is answered only to callers SilverBullet says can write that page; everyone else gets 403.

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

Drivers are in `tests/` (CDP against a Chromium on :9333; they are lab scripts, not a test suite). `tests/sidecar.test.mjs` is the sidecar's own hermetic test (fake SilverBullet upstream, real websockets and disk merges): run `node tests/sidecar.test.mjs` with the sidecar's `node_modules` installed (`cd sidecar && npm ci`).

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
