// Browser side of the sb-live bb plugin: CodeMirror 6 (Markdown) bound to a Y.Text
// over y-websocket, with remote cursors, name labels and a presence pill.
import { EditorView, basicSetup } from "codemirror";
import { keymap } from "@codemirror/view";
import { markdown } from "@codemirror/lang-markdown";
import { oneDark } from "@codemirror/theme-one-dark";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";

const base = location.pathname.replace(/\/[^/]*$/, ""); // .../plugins/sb-live/http
const COLORS = ["#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#46a5a5", "#f032e6", "#9a6324"];
const colorFor = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; };

async function main() {
  const me = (await (await fetch(base + "/me")).json()).user;
  const { pages } = await (await fetch(base + "/pages")).json();
  const params = new URLSearchParams(location.search);
  const page = params.get("page") || pages[0] || "Scratch";
  const sel = document.getElementById("pages");
  for (const p of new Set([...pages, page])) { const o = document.createElement("option"); o.value = o.textContent = p; o.selected = p === page; sel.append(o); }
  const nav = (p) => { if (p) location.search = "?page=" + encodeURIComponent(p); };
  sel.onchange = () => nav(sel.value);
  document.getElementById("go").onclick = () => nav(document.getElementById("newpage").value.trim());

  const doc = new Y.Doc();
  const ytext = doc.getText("md");
  const wsBase = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + base;
  const provider = new WebsocketProvider(wsBase, "ws", doc, { params: { page } });
  const color = colorFor(me + ":" + doc.clientID % 7);
  provider.awareness.setLocalStateField("user", { name: me, color, colorLight: color + "33" });
  const undoManager = new Y.UndoManager(ytext);

  let view = null;
  const start = () => {
    if (view) return;
    view = new EditorView({
      doc: ytext.toString(),
      extensions: [keymap.of(yUndoManagerKeymap), basicSetup, markdown(), oneDark, EditorView.lineWrapping, yCollab(ytext, provider.awareness, { undoManager })],
      parent: document.getElementById("editor"),
    });
    window.sbLive.view = view;
    view.focus();
  };
  provider.once("sync", start);
  setTimeout(() => { if (!view && !provider.synced) document.getElementById("note").textContent = "connecting..."; }, 2000);

  const pill = document.getElementById("presence");
  const render = () => {
    const live = provider.wsconnected;
    pill.innerHTML = "";
    const s = document.createElement("span"); s.textContent = live ? "\u25cf live" : "\u25cb offline"; s.style.color = live ? "#3c3" : "#c63"; pill.append(s);
    for (const [id, st] of provider.awareness.getStates()) {
      if (!st.user) continue;
      const d = document.createElement("span"); d.className = "dot" + (id === doc.clientID ? " me" : "");
      d.style.background = st.user.color; d.title = st.user.name; d.textContent = (st.user.name[0] || "?").toUpperCase();
      pill.append(d);
    }
  };
  provider.awareness.on("change", render); provider.on("status", render); render();
  window.sbLive = { doc, ytext, provider, view, me, page };
}
main().catch((e) => { document.body.append("sb-live failed: " + e.message); });
