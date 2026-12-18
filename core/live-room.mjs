// sb-live room core: one Y.Doc per page, the server is the only writer of <page>.md
// while the room is open (debounced atomic flush), and any write it did not make
// itself is merged back into the doc as a diff rebased through a Y snapshot of the
// last flush. Transport-neutral: a connection is anything with send(Uint8Array)
// and close(code, reason). Shared by the bb plugin (A2); the sidecar has its own copy.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import diff from "fast-diff";

const MSG_SYNC = 0, MSG_AWARENESS = 1, MSG_QUERY_AWARENESS = 3;

export const DEFAULT_LIMITS = Object.freeze({
  maxRooms: 16,            // open pages at once
  maxClientsPerRoom: 8,    // sockets per page
  maxPageBytes: 256 * 1024, // a page larger than this is refused (open) / not flushed (grow)
  maxMessageBytes: 512 * 1024, // one websocket frame
  maxPages: 200,           // files in the scratch space
});

// Page names: letters, digits, space, - _ . / ; no leading dot or slash, no "..".
export function validPage(page) {
  return typeof page === "string" && page.length >= 1 && page.length <= 100 &&
    /^[A-Za-z0-9 _\-./]+$/.test(page) && !page.startsWith("/") && !page.startsWith(".") &&
    !page.split("/").some((s) => s === "" || s === "." || s === ".." || s.startsWith("."));
}

export function createRooms({ space, state, flushMs = 300, idleMs = 30000, limits = {}, log = () => {} }) {
  const L = { ...DEFAULT_LIMITS, ...limits };
  space = path.resolve(space); state = path.resolve(state);
  fs.mkdirSync(space, { recursive: true, mode: 0o700 });
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const rooms = new Map();

  function pageFile(page) {
    if (!validPage(page)) throw new Error("bad page name");
    const abs = path.resolve(space, page + ".md");
    if (!abs.startsWith(space + path.sep)) throw new Error("bad page path");
    return abs;
  }
  const stateFile = (page) => path.join(state, crypto.createHash("sha256").update(page).digest("hex").slice(0, 32) + ".ybin");

  class Room {
    constructor(page) {
      this.page = page; this.file = pageFile(page);
      this.doc = new Y.Doc({ gc: false }); this.text = this.doc.getText("md");
      this.awareness = new awarenessProtocol.Awareness(this.doc); this.awareness.setLocalState(null);
      this.conns = new Map(); this.flushed = ""; this.flushedSnap = null;
      this.flushTimer = null; this.idleTimer = null; this.writing = false; this.oversize = false;
    }
    async open() {
      let disk = "";
      try { disk = await fsp.readFile(this.file, "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; }
      if (Buffer.byteLength(disk) > L.maxPageBytes) throw new Error("page too large");
      let persisted = null;
      try { persisted = await fsp.readFile(stateFile(this.page)); } catch {}
      if (persisted) {
        Y.applyUpdate(this.doc, persisted, "load");
        if (this.doc.getMap("meta").get("page") !== this.page) {
          this.doc = new Y.Doc({ gc: false }); this.text = this.doc.getText("md");
          this.awareness = new awarenessProtocol.Awareness(this.doc); this.awareness.setLocalState(null);
          persisted = null;
        }
      }
      if (!persisted) {
        this.doc.transact(() => { this.doc.getMap("meta").set("page", this.page); this.text.insert(0, disk); }, "load");
        this.flushed = disk;
      } else this.flushed = this.text.toString();
      // The room's epoch names this doc's lineage. A client keeps its doc in
      // IndexedDB across reloads; it may merge that doc's raw Y state only into the
      // same lineage. When the server's state was lost (new epoch), merging an old
      // lineage would duplicate the text, so the client rebases its edits instead.
      const meta = this.doc.getMap("meta");
      if (!meta.get("epoch")) {
        this.doc.transact(() => meta.set("epoch", crypto.randomBytes(8).toString("hex")), "load");
        await fsp.writeFile(stateFile(this.page), Y.encodeStateAsUpdate(this.doc), { mode: 0o600 });
      }
      this.epoch = meta.get("epoch");
      this.flushedSnap = Y.snapshot(this.doc);
      if (persisted && disk !== this.flushed) this.mergeDisk(disk);
      this.doc.on("update", (u, origin) => this.onUpdate(u, origin));
      this.awareness.on("update", ({ added, updated, removed }, origin) => {
        if (origin && this.conns.has(origin)) {
          const ids = this.conns.get(origin);
          added.forEach((id) => ids.add(id)); removed.forEach((id) => ids.delete(id));
        }
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_AWARENESS);
        encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, added.concat(updated, removed)));
        this.broadcast(encoding.toUint8Array(enc));
      });
      this.watch();
      log("room open", this.page, "len", this.text.length);
    }
    onUpdate(update, origin) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC); syncProtocol.writeUpdate(enc, update);
      this.broadcast(encoding.toUint8Array(enc));
      if (origin !== "disk" && origin !== "load") this.scheduleFlush();
    }
    broadcast(msg) { for (const c of this.conns.keys()) { try { c.send(msg); } catch {} } }
    scheduleFlush() {
      if (this.flushTimer) return;
      this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush().catch((e) => log("flush error", this.page, e.message)); }, flushMs);
    }
    async flush() {
      await this.checkDisk();
      const t = this.text.toString();
      if (Buffer.byteLength(t) > L.maxPageBytes) {
        if (!this.oversize) log("page over limit, not flushed", this.page);
        this.oversize = true; return;
      }
      this.oversize = false;
      if (t !== this.flushed) {
        this.writing = true;
        try {
          await fsp.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
          const tmp = this.file + ".sb-live-tmp";
          await fsp.writeFile(tmp, t, { mode: 0o600 }); await fsp.rename(tmp, this.file);
          this.flushed = t; this.flushedSnap = Y.snapshot(this.doc);
        } finally { this.writing = false; }
      }
      await fsp.writeFile(stateFile(this.page), Y.encodeStateAsUpdate(this.doc), { mode: 0o600 });
    }
    async checkDisk() {
      let disk;
      try { disk = await fsp.readFile(this.file, "utf8"); } catch (e) { if (e.code === "ENOENT") return; throw e; }
      if (disk !== this.flushed && Buffer.byteLength(disk) <= L.maxPageBytes) this.mergeDisk(disk);
    }
    mergeDisk(disk) {
      const ops = diff(this.flushed, disk);
      const old = Y.createDocFromSnapshot(this.doc, this.flushedSnap);
      const oldText = old.getText("md");
      const edits = []; let pos = 0;
      for (const [op, s] of ops) {
        if (op === 0) { pos += s.length; continue; }
        if (op === 1) edits.push({ kind: "ins", at: Y.createRelativePositionFromTypeIndex(oldText, pos, -1), s });
        else {
          edits.push({ kind: "del", from: Y.createRelativePositionFromTypeIndex(oldText, pos, 0),
            to: Y.createRelativePositionFromTypeIndex(oldText, pos + s.length, -1) });
          pos += s.length;
        }
      }
      this.doc.transact(() => {
        const abs = edits.map((e) => e.kind === "ins"
          ? { ...e, i: Y.createAbsolutePositionFromRelativePosition(e.at, this.doc)?.index ?? this.text.length }
          : { ...e, i: Y.createAbsolutePositionFromRelativePosition(e.from, this.doc)?.index ?? 0,
              j: Y.createAbsolutePositionFromRelativePosition(e.to, this.doc)?.index ?? 0 });
        abs.sort((a, b) => b.i - a.i);
        for (const e of abs) { if (e.kind === "ins") this.text.insert(e.i, e.s); else if (e.j > e.i) this.text.delete(e.i, e.j - e.i); }
      }, "disk");
      old.destroy();
      this.flushed = disk; this.flushedSnap = Y.snapshot(this.doc);
      log("merged external write", this.page);
      if (this.text.toString() !== disk) this.scheduleFlush();
      else fsp.writeFile(stateFile(this.page), Y.encodeStateAsUpdate(this.doc), { mode: 0o600 }).catch(() => {});
    }
    watch() {
      try {
        this.watcher = fs.watch(path.dirname(this.file), (ev, name) => {
          if (name && path.join(path.dirname(this.file), name.toString()) === this.file && !this.writing) {
            clearTimeout(this.watchDebounce);
            this.watchDebounce = setTimeout(() => this.checkDisk().catch((e) => log("watch", e.message)), 50);
          }
        });
      } catch (e) { log("watch failed", this.page, e.message); }
    }
    join(conn) {
      if (this.conns.size >= L.maxClientsPerRoom) { conn.close(1013, "room full"); return false; }
      clearTimeout(this.idleTimer);
      this.conns.set(conn, new Set());
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC); syncProtocol.writeSyncStep1(enc, this.doc);
      conn.send(encoding.toUint8Array(enc));
      const states = this.awareness.getStates();
      if (states.size > 0) {
        const e2 = encoding.createEncoder();
        encoding.writeVarUint(e2, MSG_AWARENESS);
        encoding.writeVarUint8Array(e2, awarenessProtocol.encodeAwarenessUpdate(this.awareness, Array.from(states.keys())));
        conn.send(encoding.toUint8Array(e2));
      }
      return true;
    }
    message(conn, msg) {
      if (!this.conns.has(conn)) return;
      if (msg.byteLength > L.maxMessageBytes) { conn.close(1009, "message too big"); return; }
      try {
        const dec = decoding.createDecoder(msg);
        const type = decoding.readVarUint(dec);
        if (type === MSG_SYNC) {
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, MSG_SYNC);
          syncProtocol.readSyncMessage(dec, enc, this.doc, conn);
          if (encoding.length(enc) > 1) conn.send(encoding.toUint8Array(enc));
        } else if (type === MSG_AWARENESS) {
          awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), conn);
        } else if (type === MSG_QUERY_AWARENESS) {
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, MSG_AWARENESS);
          encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, Array.from(this.awareness.getStates().keys())));
          conn.send(encoding.toUint8Array(enc));
        }
      } catch (e) { log("message error", this.page, e.message); }
    }
    leave(conn) {
      const ids = this.conns.get(conn);
      if (!ids) return;
      this.conns.delete(conn);
      if (ids.size) awarenessProtocol.removeAwarenessStates(this.awareness, Array.from(ids), null);
      this.armIdle();
    }
    // Close the room after idleMs with no sockets (also after an /room probe that never connects).
    armIdle() {
      if (this.conns.size) return;
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.close().catch((e) => log("close", e.message)), idleMs);
    }
    async close() {
      if (this.conns.size) return;
      clearTimeout(this.flushTimer); this.flushTimer = null;
      await this.flush();
      this.watcher?.close(); rooms.delete(this.page); this.doc.destroy();
      log("room closed", this.page);
    }
  }

  async function get(page) {
    let r = rooms.get(page);
    if (!r) {
      if (rooms.size >= L.maxRooms) throw new Error("too many open pages");
      pageFile(page);
      r = new Room(page); rooms.set(page, r);
      r.ready = r.open().catch((e) => { rooms.delete(page); throw e; });
    }
    await r.ready;
    return r;
  }

  async function listPages() {
    const out = [];
    async function walk(dir, prefix) {
      for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".")) continue;
        if (e.isDirectory()) await walk(path.join(dir, e.name), prefix + e.name + "/");
        else if (e.name.endsWith(".md")) out.push(prefix + e.name.slice(0, -3));
        if (out.length >= L.maxPages) return;
      }
    }
    await walk(space, "");
    return out.sort();
  }

  async function closeAll() {
    for (const r of [...rooms.values()]) { for (const c of [...r.conns.keys()]) { try { c.close(1001, "shutdown"); } catch {} r.leave(c); } clearTimeout(r.idleTimer); await r.close().catch(() => {}); }
  }

  return { get, listPages, closeAll, limits: L, rooms, pageCount: async () => (await listPages()).length };
}
