// Browser side of the sb-live bb plugin: CodeMirror 6 (Markdown) bound to a Y.Text
// over y-websocket, with remote cursors, name labels and a presence pill.
//
// Offline: the page's Y.Doc is kept in IndexedDB (y-indexeddb), so edits made while
// the server is unreachable survive a closed tab or a reload, and merge when the
// socket comes back. The merge is only a raw Yjs merge when the local doc and the
// server's doc share a lineage (same room epoch, GET /room). If the server lost its
// state (new epoch), the local edits are rebased as a text diff from the last text
// both sides agreed on, so nothing is duplicated and nothing typed is dropped.
import { EditorView, basicSetup } from "codemirror";
import { keymap } from "@codemirror/view";
import { markdown } from "@codemirror/lang-markdown";
import { oneDark } from "@codemirror/theme-one-dark";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import diff from "fast-diff";

const base = location.pathname.replace(/\/[^/]*$/, ""); // .../plugins/sb-live/http
const COLORS = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#46a5a5", "#f032e6", "#9a6324"];
const colorFor = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; };
const getJSON = async (u) => { const r = await fetch(base + u, { cache: "no-store" }); if (!r.ok) throw new Error(u + " " + r.status); return r.json(); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Index in `from` -> index in `to`, through their diff. A position inside a
// deleted span collapses to where the span was; an insertion at a position lands
// after the position (local text goes before concurrent remote text).
export function positionMap(from, to) {
  const ops = diff(from, to);
  return (i) => {
    let a = 0, b = 0;
    for (const [op, s] of ops) {
      const n = s.length;
      if (op === 0) { if (i <= a + n) return b + (i - a); a += n; b += n; }
      else if (op === -1) { if (i <= a + n) return b; a += n; }
      else b += n;
    }
    return b;
  };
}

// Apply the edits that turned `base` into `local` onto ytext (whose text may have
// moved on from base). A deletion is applied only where the server still holds the
// exact deleted text; with no known base (base === null) nothing is deleted at all.
export function rebaseInto(ytext, base, local) {
  const server = ytext.toString();
  const b = base === null ? server : base;
  if (local === b) return 0;
  const map = positionMap(b, server);
  const edits = []; let pos = 0, seq = 0;
  for (const [op, s] of diff(b, local)) {
    if (op === 0) { pos += s.length; continue; }
    if (op === 1) edits.push({ ins: s, at: map(pos), seq: seq++ });
    else {
      const from = map(pos), to = map(pos + s.length);
      if (base !== null && server.slice(from, to) === s) edits.push({ del: to - from, at: from, seq: seq++ });
      pos += s.length;
    }
  }
  edits.sort((x, y) => y.at - x.at || y.seq - x.seq);
  ytext.doc.transact(() => { for (const e of edits) e.ins !== undefined ? ytext.insert(e.at, e.ins) : ytext.delete(e.at, e.del); }, "rebase");
  return edits.length;
}

async function main() {
  // App shell (web/sw.js): classic, scoped to this route; a failure only costs offline reload.
  if ("serviceWorker" in navigator) navigator.serviceWorker.register(base + "/sw.js").catch((e) => console.warn("[sb-live] sw", e));
  const ME = "sb-live:" + location.host + base + ":me";
  const me = await getJSON("/me").then((j) => { if (j.user) localStorage.setItem(ME, j.user); return j.user; },
    () => localStorage.getItem(ME) || "offline");
  const pages = await getJSON("/pages").then((j) => j.pages, () => []);
  const params = new URLSearchParams(location.search);
  const page = params.get("page") || pages[0] || "Scratch";
  const sel = document.getElementById("pages");
  for (const p of new Set([...pages, page])) { const o = document.createElement("option"); o.value = o.textContent = p; o.selected = p === page; sel.append(o); }
  const nav = (p) => { if (p) location.search = "?page=" + encodeURIComponent(p); };
  sel.onchange = () => nav(sel.value);
  document.getElementById("go").onclick = () => nav(document.getElementById("newpage").value.trim());
  const note = document.getElementById("note");

  const KEY = "sb-live:" + location.host + base + ":" + page;
  const SYNCED = KEY + ":synced"; // { epoch, text }: the last text this tab and the server agreed on
  const wsBase = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + base;
  const S = (window.sbLive = { me, page, KEY });

  let doc, ytext, idb, provider = null, view = null, epoch = null;
  const openLocal = async () => {
    doc = new Y.Doc(); ytext = doc.getText("md");
    idb = new IndexeddbPersistence(KEY, doc); await idb.whenSynced;
    Object.assign(S, { doc, ytext, idb });
  };
  const readSynced = () => { try { return JSON.parse(localStorage.getItem(SYNCED) || "null"); } catch { return null; } };
  let saveT = null;
  const recordSynced = () => {
    if (!provider?.synced || !provider.wsconnected) return;
    clearTimeout(saveT);
    saveT = setTimeout(() => localStorage.setItem(SYNCED, JSON.stringify({ epoch, text: ytext.toString() })), 200);
  };

  const pill = document.getElementById("presence");
  const render = () => {
    const live = !!provider?.wsconnected;
    pill.innerHTML = "";
    const s = document.createElement("span"); s.textContent = live ? "\u25cf live" : "\u25cb offline"; s.style.color = live ? "#3c3" : "#c63"; pill.append(s);
    if (!provider) return;
    for (const [id, st] of provider.awareness.getStates()) {
      if (!st.user) continue;
      const d = document.createElement("span"); d.className = "dot" + (id === doc.clientID ? " me" : "");
      d.style.background = st.user.color; d.title = st.user.name; d.textContent = (st.user.name[0] || "?").toUpperCase();
      pill.append(d);
    }
  };

  const awarenessFor = () => provider ? provider.awareness : null;
  const mount = () => {
    if (view) { view.destroy(); view = null; }
    const undoManager = new Y.UndoManager(ytext);
    const ext = [keymap.of(yUndoManagerKeymap), basicSetup, markdown(), oneDark, EditorView.lineWrapping];
    // Before the socket is up there is no awareness to share; bind without cursors,
    // and remount once the provider exists (cursor positions carry over).
    const aw = awarenessFor();
    ext.push(yCollab(ytext, aw, { undoManager }));
    const sel0 = S.view?.state.selection;
    view = new EditorView({ doc: ytext.toString(), extensions: ext, parent: document.getElementById("editor") });
    if (sel0 && sel0.main.head <= view.state.doc.length) view.dispatch({ selection: { anchor: sel0.main.anchor, head: sel0.main.head } });
    S.view = view; view.focus();
  };
  const connect = () => {
    provider = new WebsocketProvider(wsBase, "ws", doc, { params: { page, epoch } });
    // The server lost this lineage while we were connected or away (4409): rebase.
    provider.on("connection-close", (ev) => { if (ev && ev.code === 4409) relineage().catch((e) => (note.textContent = "rebase failed: " + e.message)); });
    const color = colorFor(me + ":" + doc.clientID % 7);
    provider.awareness.setLocalStateField("user", { name: me, color, colorLight: color + "33" });
    provider.awareness.on("change", render); provider.on("status", render);
    provider.on("sync", (ok) => ok && recordSynced());
    doc.on("update", recordSynced);
    S.provider = provider; render();
  };

  // Carry this tab's text into the server's current lineage as a rebase.
  let rebasing = false;
  const relineage = async () => {
    if (rebasing) return; rebasing = true;
    try {
      const localEpoch = doc.getMap("meta").get("epoch");
      const local = ytext.toString();
      const synced = readSynced();
      const base = synced && synced.epoch === localEpoch ? synced.text : null;
      if (provider) { provider.destroy(); provider = null; }
      await idb.clearData(); // drops the old lineage from IndexedDB
      doc.destroy();
      epoch = await roomEpoch();
      await openLocal();
      connect();
      await new Promise((r) => provider.once("sync", r));
      const n = rebaseInto(ytext, base, local);
      S.rebased = { from: localEpoch, to: epoch, edits: n, base: base === null ? "unknown" : "known" };
      mount(); render();
    } finally { rebasing = false; }
  };
  // Find the server's lineage; keep trying while offline (edits go to IndexedDB meanwhile).
  const roomEpoch = async () => {
    for (;;) {
      try { const e = (await getJSON("/room?page=" + encodeURIComponent(page))).epoch; note.textContent = "scratch space \u00b7 live for everyone signed in"; return e; }
      catch { note.textContent = "offline \u2014 edits are kept on this device"; render(); await sleep(3000); }
    }
  };

  await openLocal();
  const hadLocal = ytext.length > 0 || doc.getMap("meta").size > 0;
  if (hadLocal) mount(); // offline-first: the last local state is editable right away

  epoch = await roomEpoch();
  const localEpoch = doc.getMap("meta").get("epoch");
  if (!hadLocal || localEpoch === epoch) {
    connect();                        // same lineage (or nothing local): plain Yjs merge
    if (!hadLocal) await new Promise((r) => provider.once("sync", r));
    mount(); render();
  } else {
    await relineage(); // different lineage: carry the local text over as a rebase, never a raw merge
  }
}
main().catch((e) => { document.body.append("sb-live failed: " + e.message); });
