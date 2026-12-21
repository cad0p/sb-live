// sb-live sidecar: live co-editing for a stock SilverBullet 2.12.1 server.
//
//   browser --HTTP/SSE/WS--> sidecar --HTTP/SSE--> SilverBullet (unchanged binary)
//
// * Every HTTP request (and SSE) is proxied to SilverBullet untouched, except
//   /.client/* and /service_worker.js, which are served from the rebuilt
//   client bundle (SilverBullet's own client + the live module).
// * /.live/info answers who the caller is (for the cursor label).
// * /.live/ws/<page> is a y-websocket room per open page. The sidecar holds the
//   page's Y.Doc and is the ONLY writer of <page>.md while the room is open:
//   it flushes the text to disk (debounced), and merges any write it did not
//   make itself (an agent, git, another tool) back into the Y.Doc as a diff
//   rebased through a Y snapshot of the last flush, so nothing is lost either way.
// * The Y.Doc's update log is kept next to the space (.sb-live/) so a client
//   that was offline across a room close or a sidecar restart still merges.
// * Each line of a page has an author in a map kept beside the room snapshot
//   (never in the .md): a Yjs update from a connection takes that connection's
//   gate username, a disk merge takes "agent". GET /.live/blame/<page> serves
//   it under the same SB rw admission as the websocket.
// * A disk merge also sets a synthetic awareness peer ("your agent") with its
//   cursor at the first changed range, held for a couple of seconds after the
//   last agent write, so every open editor shows the agent editing.
//
// Auth: a WS upgrade is allowed only if SilverBullet itself answers the
// caller's own cookies with rw on that page (GET /.fs/<page>.md X-Get-Meta).
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import diff from "fast-diff";

const PORT = +(process.env.LIVE_PORT || 3470);
const HOST = process.env.LIVE_HOST || "127.0.0.1";
const UPSTREAM = new URL(process.env.LIVE_UPSTREAM || "http://127.0.0.1:3460");
const SPACE = path.resolve(process.env.LIVE_SPACE || "./space");
const BUNDLE = path.resolve(process.env.LIVE_BUNDLE || "./client");
const STATE = path.resolve(process.env.LIVE_STATE || path.join(SPACE, ".sb-live"));
const FLUSH_MS = +(process.env.LIVE_FLUSH_MS || 300);
const ROOM_IDLE_MS = +(process.env.LIVE_ROOM_IDLE_MS || 30000);
const AGENT_HOLD_MS = +(process.env.LIVE_AGENT_HOLD_MS || 2500);
const AGENT_NAME = "your agent";
const AGENT_COLOR = "#7c3aed";
// A fixed awareness clientID for the synthetic agent peer. Browser clients use
// random 32-bit ids from Y.Doc, so this never collides in practice; it is kept
// out of every connection's set so a client leaving never removes it.
const AGENT_CLIENT_ID = 0x5b1a9e01;
const log = (...a) => console.log(new Date().toISOString(), ...a);

fs.mkdirSync(STATE, { recursive: true });

// Room snapshots and blame maps under STATE are a DIRECT restic backup path in
// pc-tenant (the sidecar's state directory, /var/lib/pc-sblive): a backup walks
// the directory while the sidecar runs, so every file is written to a temp name
// and renamed into place. A walk then sees each file either old or new, never a
// half-written Yjs update or blame JSON. The .ybin/.blame pair can be one
// flush apart; the blame map's line count is checked against the doc on load
// and falls back to null authors, so it can only be stale, never wrong-shaped.
let tmpSeq = 0;
async function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

// ---------------------------------------------------------------- pages/files
function pageFile(page) {
  const rel = page + ".md";
  const abs = path.resolve(SPACE, rel);
  if (!abs.startsWith(SPACE + path.sep) || abs.includes(`${path.sep}.sb-live${path.sep}`)) {
    throw new Error("bad page path");
  }
  return abs;
}
const stateFile = (page) =>
  path.join(STATE, crypto.createHash("sha256").update(page).digest("hex").slice(0, 32) + ".ybin");
const blameFile = (page) =>
  path.join(STATE, crypto.createHash("sha256").update(page).digest("hex").slice(0, 32) + ".blame.json");

// -------------------------------------------------------------------- blame
// Recompute the author of every line of `newText` from the author map of
// `oldText`. A line whose text survives unchanged (same content, matched in
// order by an LCS of the middle section) keeps its old author; new or changed
// lines take `author`. Outside the per-line map: a writer is the gate
// username that SilverBullet admitted the socket for, external writers "agent".
function blameLineAuthors(oldLines, newLines, oldAuthors, author) {
  const n = oldLines.length, m = newLines.length;
  const result = new Array(m);
  let p = 0;
  while (p < n && p < m && oldLines[p] === newLines[p]) { result[p] = oldAuthors[p] ?? null; p++; }
  let s = 0;
  while (s < n - p && s < m - p && oldLines[n - 1 - s] === newLines[m - 1 - s]) {
    result[m - 1 - s] = oldAuthors[n - 1 - s] ?? null; s++;
  }
  const on = n - p - s, mn = m - p - s;
  if (mn <= 0) return result;
  if (on <= 0 || on * mn > 4000000) {
    // No old line to match, or a rewrite too big to align: every middle line
    // belongs to this change.
    for (let j = 0; j < mn; j++) result[p + j] = author;
    return result;
  }
  const om = oldLines.slice(p, n - s), nm = newLines.slice(p, m - s);
  // dp[i][j] = LCS length of om[i..] and nm[j..].
  const w = mn + 1;
  const dp = new Int32Array((on + 1) * w);
  for (let i = on - 1; i >= 0; i--) {
    for (let j = mn - 1; j >= 0; j--) {
      dp[i * w + j] = om[i] === nm[j]
        ? 1 + dp[(i + 1) * w + j + 1]
        : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  let i = 0, j = 0;
  while (i < on && j < mn) {
    if (om[i] === nm[j]) {
      result[p + j] = oldAuthors[p + i] ?? null;
      i++; j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      i++;
    } else {
      result[p + j] = author;
      j++;
    }
  }
  for (; j < mn; j++) result[p + j] = author;
  return result;
}

// The first changed range of `newText` against `oldText`, as [start, end) in
// new-text offsets; a pure deletion is a zero-width caret at the deletion point.
function firstChangeRange(oldText, newText) {
  if (oldText === newText) return null;
  const ops = diff(oldText, newText);
  let n = 0;
  for (const [op, s] of ops) {
    if (op === 0) { n += s.length; continue; }
    return op === 1 ? { start: n, end: n + s.length } : { start: n, end: n };
  }
  return null;
}

const agentUpdate = (awareness, state) => {
  const prev = awareness.meta.get(AGENT_CLIENT_ID);
  const clock = (prev ? prev.clock : 0) + 1;
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 1);
  encoding.writeVarUint(enc, AGENT_CLIENT_ID);
  encoding.writeVarUint(enc, clock);
  encoding.writeVarString(enc, JSON.stringify(state));
  return encoding.toUint8Array(enc);
};

// ---------------------------------------------------------------------- rooms
const MSG_SYNC = 0, MSG_AWARENESS = 1, MSG_QUERY_AWARENESS = 3;
const rooms = new Map();

class Room {
  constructor(page) {
    this.page = page;
    this.file = pageFile(page);
    this.doc = new Y.Doc({ gc: false }); // snapshots of the last flush need the deleted items
    this.text = this.doc.getText("md");
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState(null);
    this.conns = new Map(); // ws -> Set<awareness clientID>
    this.users = new Map(); // ws -> gate username (null when the proxy sent none)
    this.flushed = ""; // text last written to / read from disk
    this.flushedSnap = null; // Y snapshot at that moment
    this.flushTimer = null;
    this.idleTimer = null;
    this.writing = false;
    this.lastText = ""; // text at the last applied change (for the blame diff)
    this.authors = []; // per line: gate username, "agent", or null (unknown)
    this.agentTimer = null; // holds the synthetic agent caret after a disk merge
  }

  async open() {
    let disk = "";
    try { disk = await fsp.readFile(this.file, "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; }
    let persisted = null;
    try { persisted = await fsp.readFile(stateFile(this.page)); } catch {}
    if (persisted) {
      Y.applyUpdate(this.doc, persisted, "load");
      const meta = this.doc.getMap("meta");
      if (meta.get("page") !== this.page) { // hash collision or foreign file: start over
        this.doc = new Y.Doc({ gc: false }); this.text = this.doc.getText("md");
        this.awareness = new awarenessProtocol.Awareness(this.doc); this.awareness.setLocalState(null);
        persisted = null;
      }
    }
    if (!persisted) {
      this.doc.transact(() => {
        this.doc.getMap("meta").set("page", this.page);
        this.text.insert(0, disk);
      }, "load");
      this.flushed = disk;
    } else {
      this.flushed = this.text.toString();
    }
    this.lastText = this.text.toString();
    this.authors = await this.readBlame();
    this.flushedSnap = Y.snapshot(this.doc);
    this.doc.on("update", (update, origin) => this.onUpdate(update, origin));
    this.awareness.on("update", ({ added, updated, removed }, origin) => {
      const changed = added.concat(updated, removed);
      const conn = origin;
      if (conn && this.conns.has(conn)) {
        const ids = this.conns.get(conn);
        added.forEach((id) => ids.add(id)); removed.forEach((id) => ids.delete(id));
      }
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_AWARENESS);
      encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
      this.broadcast(encoding.toUint8Array(enc));
    });
    if (persisted && disk !== this.flushed) {
      log("room", this.page, "disk moved while closed, merging", this.flushed.length, "->", disk.length);
      this.mergeDisk(disk);
    }
    this.watch();
    log("room open", this.page, "len", this.text.length);
  }

  async readBlame() {
    const n = this.lastText.split("\n").length;
    try {
      const j = JSON.parse(await fsp.readFile(blameFile(this.page), "utf8"));
      if (j && j.page === this.page && Array.isArray(j.authors) && j.authors.length === n) {
        return j.authors.map((v) => (typeof v === "string" ? v : null));
      }
    } catch {}
    return new Array(n).fill(null);
  }

  async persistState() {
    await writeAtomic(stateFile(this.page), Y.encodeStateAsUpdate(this.doc));
    await writeAtomic(blameFile(this.page), JSON.stringify({ version: 1, page: this.page, authors: this.authors }));
  }

  authorFor(origin) {
    if (origin === "disk") return "agent";
    if (origin && this.users.has(origin)) return this.users.get(origin);
    return null;
  }

  onUpdate(update, origin) {
    const oldText = this.lastText;
    const newText = this.text.toString();
    this.lastText = newText;
    if (oldText !== newText) {
      this.authors = blameLineAuthors(oldText.split("\n"), newText.split("\n"), this.authors, this.authorFor(origin));
      // An external write (agent, git, the SB API) shows up as a caret in
      // every open editor while the room has one; nobody watching, no caret.
      if (origin === "disk" && this.conns.size > 0) this.showAgentCursor(oldText, newText);
    }
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, update);
    this.broadcast(encoding.toUint8Array(enc));
    if (origin !== "disk" && origin !== "load") this.scheduleFlush();
  }

  showAgentCursor(oldText, newText) {
    const range = firstChangeRange(oldText, newText);
    if (!range) return;
    const state = {
      user: { name: AGENT_NAME, color: AGENT_COLOR, colorLight: AGENT_COLOR + "33" },
      cursor: {
        anchor: Y.createRelativePositionFromTypeIndex(this.text, range.start),
        head: Y.createRelativePositionFromTypeIndex(this.text, range.end),
      },
    };
    awarenessProtocol.applyAwarenessUpdate(this.awareness, agentUpdate(this.awareness, state), "agent");
    clearTimeout(this.agentTimer);
    this.agentTimer = setTimeout(() => {
      this.agentTimer = null;
      awarenessProtocol.applyAwarenessUpdate(this.awareness, agentUpdate(this.awareness, null), "agent");
    }, AGENT_HOLD_MS);
    if (this.agentTimer.unref) this.agentTimer.unref();
  }

  broadcast(msg) {
    for (const ws of this.conns.keys()) if (ws.readyState === 1) ws.send(msg);
  }

  scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush().catch((e) => log("flush error", this.page, e)); }, FLUSH_MS);
  }

  async flush() {
    // A write somebody else made since our last flush must be merged first,
    // or this flush would overwrite it.
    await this.checkDisk();
    const t = this.text.toString();
    if (t !== this.flushed) {
      this.writing = true;
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".sb-live-tmp";
      await fsp.writeFile(tmp, t);
      await fsp.rename(tmp, this.file);
      this.flushed = t;
      this.flushedSnap = Y.snapshot(this.doc);
      this.writing = false;
    }
    await this.persistState();
  }

  async checkDisk() {
    let disk;
    try { disk = await fsp.readFile(this.file, "utf8"); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    if (disk !== this.flushed) this.mergeDisk(disk);
  }

  // Apply (flushed -> disk) to the live doc. Offsets of the diff are in the
  // flushed text; the live text may have moved on since, so each offset is
  // pinned to a Y item in the flush-time snapshot and resolved in the live doc.
  mergeDisk(disk) {
    const ops = diff(this.flushed, disk);
    const old = Y.createDocFromSnapshot(this.doc, this.flushedSnap);
    const oldText = old.getText("md");
    const edits = [];
    let pos = 0;
    for (const [op, s] of ops) {
      if (op === 0) { pos += s.length; continue; }
      const startRel = Y.createRelativePositionFromTypeIndex(oldText, pos, -1);
      if (op === 1) edits.push({ kind: "ins", at: startRel, s });
      else {
        const endRel = Y.createRelativePositionFromTypeIndex(oldText, pos + s.length, -1);
        edits.push({ kind: "del", from: Y.createRelativePositionFromTypeIndex(oldText, pos, 0), to: endRel, len: s.length });
        pos += s.length;
      }
    }
    this.doc.transact(() => {
      // Resolve everything first, then apply back to front.
      const abs = edits.map((e) => e.kind === "ins"
        ? { ...e, i: Y.createAbsolutePositionFromRelativePosition(e.at, this.doc)?.index ?? this.text.length }
        : { ...e, i: Y.createAbsolutePositionFromRelativePosition(e.from, this.doc)?.index ?? 0,
            j: Y.createAbsolutePositionFromRelativePosition(e.to, this.doc)?.index ?? 0 });
      abs.sort((a, b) => b.i - a.i);
      for (const e of abs) {
        if (e.kind === "ins") this.text.insert(e.i, e.s);
        else if (e.j > e.i) this.text.delete(e.i, e.j - e.i);
      }
    }, "disk");
    old.destroy();
    this.flushed = disk;
    this.flushedSnap = Y.snapshot(this.doc);
    log("merged external write into", this.page, ops.filter((o) => o[0]).length, "hunks");
    // The live text may now differ from disk (local edits on top): write it back.
    if (this.text.toString() !== disk) this.scheduleFlush();
    else this.persistState().catch(() => {});
  }

  watch() {
    try {
      this.watcher = fs.watch(path.dirname(this.file), (ev, name) => {
        if (name && path.join(path.dirname(this.file), name.toString()) === this.file && !this.writing) {
          clearTimeout(this.watchDebounce);
          this.watchDebounce = setTimeout(() => this.checkDisk().catch((e) => log("watch", e)), 50);
        }
      });
    } catch (e) { log("watch failed", this.page, e.message); }
  }

  join(ws, user) {
    clearTimeout(this.idleTimer);
    this.conns.set(ws, new Set());
    this.users.set(ws, user || null);
    ws.on("message", (data) => this.onMessage(ws, new Uint8Array(data)));
    ws.on("close", () => this.leave(ws));
    // sync step 1 + current awareness
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeSyncStep1(enc, this.doc);
    ws.send(encoding.toUint8Array(enc));
    const states = this.awareness.getStates();
    if (states.size > 0) {
      const e2 = encoding.createEncoder();
      encoding.writeVarUint(e2, MSG_AWARENESS);
      encoding.writeVarUint8Array(e2, awarenessProtocol.encodeAwarenessUpdate(this.awareness, Array.from(states.keys())));
      ws.send(encoding.toUint8Array(e2));
    }
  }

  onMessage(ws, msg) {
    try {
      const dec = decoding.createDecoder(msg);
      const type = decoding.readVarUint(dec);
      if (type === MSG_SYNC) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.readSyncMessage(dec, enc, this.doc, ws);
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
      } else if (type === MSG_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), ws);
      } else if (type === MSG_QUERY_AWARENESS) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_AWARENESS);
        encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, Array.from(this.awareness.getStates().keys())));
        ws.send(encoding.toUint8Array(enc));
      }
    } catch (e) { log("message error", this.page, e.message); }
  }

  leave(ws) {
    const ids = this.conns.get(ws);
    this.conns.delete(ws);
    this.users.delete(ws);
    if (ids && ids.size) awarenessProtocol.removeAwarenessStates(this.awareness, Array.from(ids), null);
    if (this.conns.size === 0) {
      this.idleTimer = setTimeout(() => this.close().catch((e) => log("close", e)), ROOM_IDLE_MS);
    }
  }

  async close() {
    if (this.conns.size) return;
    clearTimeout(this.flushTimer); this.flushTimer = null;
    clearTimeout(this.agentTimer); this.agentTimer = null;
    clearTimeout(this.watchDebounce); this.watchDebounce = null;
    await this.flush();
    this.watcher?.close();
    rooms.delete(this.page);
    this.doc.destroy();
    log("room closed", this.page);
  }
}

async function getRoom(page) {
  let r = rooms.get(page);
  if (!r) {
    r = new Room(page);
    rooms.set(page, r);
    r.ready = r.open().catch((e) => { rooms.delete(page); throw e; });
  }
  await r.ready;
  return r;
}

// ----------------------------------------------------------------- upstream
function upstreamRequest(method, p, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: UPSTREAM.hostname, port: UPSTREAM.port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

function fwdHeaders(req) {
  const h = {};
  for (const k of ["cookie", "authorization", "x-forwarded-user", "x-forwarded-email", "x-forwarded-preferred-username"]) {
    if (req.headers[k]) h[k] = req.headers[k];
  }
  return h;
}

const encodePagePath = (page) => "/.fs/" + page.split("/").map(encodeURIComponent).join("/") + ".md";

async function canWrite(req, page) {
  const r = await upstreamRequest("GET", encodePagePath(page), { ...fwdHeaders(req), "x-get-meta": "true" });
  if (r.status === 200) return (r.headers["x-permission"] || "rw") === "rw";
  if (r.status === 404) {
    const c = await upstreamRequest("GET", "/.config", fwdHeaders(req));
    if (c.status !== 200) return false;
    try { return JSON.parse(c.body.toString()).readOnly === false; } catch { return false; }
  }
  return false;
}

function whoIs(req) {
  return req.headers["x-forwarded-preferred-username"] || req.headers["x-forwarded-user"] ||
    req.headers["x-forwarded-email"] || null;
}

// The per-line author map for a page. An open room answers from memory; a
// closed one from its persisted map (same file the room writes beside the room
// snapshot), with a line count taken from the .md and null (unknown) otherwise.
async function blameSnapshot(page) {
  const room = rooms.get(page);
  if (room) { await room.ready; return room.authors.slice(); }
  let text = "";
  try { text = await fsp.readFile(pageFile(page), "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; }
  const n = text.split("\n").length;
  try {
    const j = JSON.parse(await fsp.readFile(blameFile(page), "utf8"));
    if (j && j.page === page && Array.isArray(j.authors) && j.authors.length === n) {
      return j.authors.map((v) => (typeof v === "string" ? v : null));
    }
  } catch {}
  return new Array(n).fill(null);
}

// ---------------------------------------------------------------- HTTP server
const MIME = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".map": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json" };

async function serveBundle(req, res, rel) {
  const abs = path.resolve(BUNDLE, "." + rel);
  if (!abs.startsWith(BUNDLE + path.sep)) return false;
  let data;
  try { data = await fsp.readFile(abs); } catch { return false; }
  // The SPA shell is templated by the server: never serve ours.
  if (rel.endsWith("/index.html")) return false;
  res.writeHead(200, { "content-type": MIME[path.extname(abs)] || "application/octet-stream", "cache-control": "no-cache" });
  res.end(data);
  return true;
}

function proxy(req, res) {
  const headers = { ...req.headers, host: UPSTREAM.host };
  const up = http.request({ host: UPSTREAM.hostname, port: UPSTREAM.port, method: req.method, path: req.url, headers }, (ur) => {
    res.writeHead(ur.statusCode, ur.headers);
    ur.pipe(res);
  });
  up.on("error", (e) => { if (!res.headersSent) res.writeHead(502); res.end("upstream: " + e.message); });
  req.pipe(up);
  res.on("close", () => up.destroy());
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/.live/info") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ live: true, user: whoIs(req), version: 1 }));
    return;
  }
  if (req.method === "GET" && u.pathname.startsWith("/.live/blame/")) {
    let page;
    try {
      page = decodeURIComponent(u.pathname.slice("/.live/blame/".length));
      pageFile(page);
    } catch {
      res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "bad page" }));
      return;
    }
    // Same admission as the websocket: SilverBullet must answer rw for the
    // caller's own cookies. The map names gate usernames, so it is only shown
    // to people who can write the page.
    let allowed = false;
    try { allowed = await canWrite(req, page); } catch {}
    if (!allowed) {
      res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "forbidden" }));
      return;
    }
    try {
      const authors = await blameSnapshot(page);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ version: 1, page, authors }));
    } catch (e) {
      log("blame error", page, e.message);
      res.writeHead(500, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "internal" }));
    }
    return;
  }
  if (req.method === "GET" && (u.pathname.startsWith("/.client/") || u.pathname === "/service_worker.js")) {
    if (await serveBundle(req, res, u.pathname)) return;
  }
  proxy(req, res);
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", async (req, socket, head) => {
  const u = new URL(req.url, "http://x");
  if (!u.pathname.startsWith("/.live/ws/")) { socket.destroy(); return; }
  let page;
  try {
    page = decodeURIComponent(u.pathname.slice("/.live/ws/".length));
    pageFile(page);
    if (!(await canWrite(req, page))) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); socket.destroy(); return; }
  } catch (e) { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, async (ws) => {
    ws.binaryType = "arraybuffer";
    // A client sends its sync step 1 as soon as the socket opens; opening the
    // room is async (disk read). Buffer whatever arrives until join() attaches
    // its own listener, then replay it in order.
    const pending = [];
    const queued = (data) => pending.push(new Uint8Array(data));
    ws.on("message", queued);
    try {
      const room = await getRoom(page);
      room.join(ws, whoIs(req));
      ws.off("message", queued);
      for (const msg of pending) room.onMessage(ws, msg);
    } catch (e) { log("room open failed", page, e.message); ws.close(1011); }
  });
});

server.listen(PORT, HOST, () => log(`sb-live on http://${HOST}:${server.address().port} -> ${UPSTREAM.href}, space ${SPACE}`));

async function shutdown() {
  log("shutdown: flushing", rooms.size, "rooms");
  for (const r of rooms.values()) { try { clearTimeout(r.flushTimer); await r.flush(); } catch {} }
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
