// Sidecar tests: agent caret on a disk merge, per-line blame map, persistence,
// and the blame route's admission. Uses a fake SilverBullet upstream so no
// binary or browser is needed; run with:
//   TMPDIR=/data/tmp/docs-cursor/tmp node --test tests/sidecar.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as Y from "../sidecar/node_modules/yjs/dist/yjs.mjs";
import * as syncProtocol from "../sidecar/node_modules/y-protocols/sync.js";
import * as awarenessProtocol from "../sidecar/node_modules/y-protocols/awareness.js";
import * as encoding from "../sidecar/node_modules/lib0/encoding.js";
import * as decoding from "../sidecar/node_modules/lib0/decoding.js";
import WebSocket from "../sidecar/node_modules/ws/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "sidecar", "server.mjs");
const MSG_SYNC = 0, MSG_AWARENESS = 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms = 3000, step = 25) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await sleep(step);
  }
}

function startUpstream() {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const ro = String(req.headers.cookie || "").includes("ro=1");
      if (req.url.startsWith("/.fs/")) {
        res.writeHead(200, { "x-permission": ro ? "ro" : "rw" });
        res.end("");
      } else if (req.url === "/.config") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ readOnly: false }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}

async function startSidecar(env = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "sb-live-test-"));
  const space = path.join(dir, "space");
  const state = path.join(dir, "state");
  const bundle = path.join(dir, "client");
  await fsp.mkdir(space, { recursive: true });
  await fsp.mkdir(bundle, { recursive: true });
  const upstream = await startUpstream();
  const up = upstream.address().port;
  const child = spawn(process.execPath, [SERVER], {
    cwd: path.join(HERE, "..", "sidecar"),
    env: {
      ...process.env,
      LIVE_PORT: "0",
      LIVE_HOST: "127.0.0.1",
      LIVE_UPSTREAM: `http://127.0.0.1:${up}`,
      LIVE_SPACE: space,
      LIVE_BUNDLE: bundle,
      LIVE_STATE: state,
      LIVE_FLUSH_MS: "80",
      LIVE_ROOM_IDLE_MS: "300",
      LIVE_AGENT_HOLD_MS: "400",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const port = await waitFor(() => {
    const m = out.match(/sb-live on http:\/\/127\.0\.0\.1:(\d+)/);
    return m ? +m[1] : null;
  }, 5000);
  return {
    dir, space, state, port,
    base: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill("SIGTERM");
      await Promise.race([new Promise((r) => child.once("exit", r)), sleep(1000)]);
      if (child.exitCode === null) child.kill("SIGKILL");
      upstream.closeAllConnections?.();
      upstream.close();
      await fsp.rm(dir, { recursive: true, force: true });
    },
    async writeDisk(page, text) {
      const file = path.join(space, page + ".md");
      const tmp = file + ".tmp";
      await fsp.writeFile(tmp, text);
      await fsp.rename(tmp, file);
    },
  };
}

async function connect(base, page, headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${new URL(base).port}/.live/ws/${encodeURIComponent(page)}`, { headers });
  const doc = new Y.Doc();
  const text = doc.getText("md");
  const awareness = new awarenessProtocol.Awareness(doc);
  awareness.setLocalState(null);
  const c = { ws, doc, text, awareness, synced: false };
  ws.on("message", (data) => {
    const dec = decoding.createDecoder(new Uint8Array(data));
    const type = decoding.readVarUint(dec);
    if (type === MSG_SYNC) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.readSyncMessage(dec, enc, doc, c);
      if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
    } else if (type === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(awareness, decoding.readVarUint8Array(dec), c);
    }
  });
  c.docUpdate = (update, origin) => {
    if (origin === c) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, update);
    ws.send(encoding.toUint8Array(enc));
  };
  doc.on("update", c.docUpdate);
  c.ready = new Promise((resolve, reject) => {
    ws.on("open", () => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeSyncStep1(enc, doc);
      ws.send(encoding.toUint8Array(enc));
      resolve(c);
    });
    ws.on("error", (e) => {
      try { awareness.destroy(); doc.destroy(); } catch {}
      reject(e);
    });
  });
  c.edit = (fn) => doc.transact(() => fn(text), "local");
  c.close = () => new Promise((resolve) => {
    doc.off("update", c.docUpdate);
    const done = () => { try { awareness.destroy(); doc.destroy(); } catch {} resolve(); };
    if (ws.readyState === WebSocket.CLOSED) return done();
    ws.once("close", done);
    try { ws.close(); } catch { done(); }
  });
  await c.ready;
  // Wait for the server's sync step2 to land (our doc gets the page text).
  await waitFor(() => c.text.length > 0 || c.synced, 3000).catch(() => {});
  c.synced = true;
  return c;
}

async function blame(base, page, headers = {}) {
  const r = await fetch(`${base}/.live/blame/${encodeURIComponent(page)}`, { headers });
  return { status: r.status, body: await r.json().catch(() => null) };
}

function agentState(awareness) {
  for (const [id, st] of awareness.getStates()) {
    if (st && st.user && st.user.name === "your agent") return { id, st };
  }
  return null;
}

test("person edit then agent disk write: blame map, agent caret, persistence", async (t) => {
  const sc = await startSidecar();
  t.after(() => sc.stop());
  let c, c2;
  t.after(async () => { await c?.close().catch(() => {}); await c2?.close().catch(() => {}); });
  await sc.writeDisk("Note", "Line one.\nLine two.\n");
  c = await connect(sc.base, "Note", { "x-forwarded-preferred-username": "pier" });
  await waitFor(() => c.text.toString() === "Line one.\nLine two.\n");
  assert.deepEqual((await blame(sc.base, "Note")).body.authors, [null, null, null]);

  // The person types at the end of line one.
  const at = "Line one.".length;
  c.edit((text) => text.insert(at, " (pier)"));
  await waitFor(async () => (await blame(sc.base, "Note")).body.authors[0] === "pier");
  assert.deepEqual((await blame(sc.base, "Note")).body.authors, ["pier", null, null]);

  // The agent reads the file after the sidecar's debounced flush, then writes.
  await waitFor(async () => (await fsp.readFile(path.join(sc.space, "Note.md"), "utf8")) === "Line one. (pier)\nLine two.\n");
  // The agent writes the file on disk: line two changes, line one is untouched.
  await sc.writeDisk("Note", "Line one. (pier)\nLine two from agent.\n");
  await waitFor(() => c.text.toString() === "Line one. (pier)\nLine two from agent.\n");
  await waitFor(async () => (await blame(sc.base, "Note")).body.authors[1] === "agent");
  assert.deepEqual((await blame(sc.base, "Note")).body.authors, ["pier", "agent", null]);

  // The open editor sees a synthetic "your agent" caret at the changed line.
  const agent = await waitFor(() => agentState(c.awareness), 1000); // agent caret
  assert.equal(agent.st.user.name, "your agent");
  assert.equal(agent.st.user.color, "#7c3aed");
  const anchor = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(agent.st.cursor.anchor), c.doc);
  const head = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(agent.st.cursor.head), c.doc);
  assert.equal(anchor.type, c.text);
  assert.equal(head.type, c.text);
  // The first changed range is on line two (index 1 in CodeMirror's 0-based lines).
  const lineStart = c.text.toString().indexOf("Line two from agent.");
  assert.ok(anchor.index >= lineStart && anchor.index <= lineStart + "Line two from agent.".length, `anchor ${anchor.index} not on changed line`);
  assert.ok(head.index >= anchor.index && head.index <= c.text.length);

  // It is held for LIVE_AGENT_HOLD_MS after the last agent write, then removed.
  await waitFor(() => !agentState(c.awareness), 2000);

  // A person later editing an agent line takes that line back.
  const line2 = c.text.toString().indexOf("Line two from agent.");
  c.edit((text) => {
    text.delete(line2, "Line two from agent.".length);
    text.insert(line2, "Line two. (pier)");
  });
  await waitFor(async () => (await blame(sc.base, "Note")).body.authors[1] === "pier");
  assert.deepEqual((await blame(sc.base, "Note")).body.authors, ["pier", "pier", null]);

  // Room closes after idle; the map is persisted beside the room snapshot and
  // served for a closed room, and a new room reads it back. Both files are
  // replaced by rename, so the state dir holds complete files and no temp file.
  await c.close();
  await sleep(700);
  const stateFiles = await fsp.readdir(sc.state);
  assert.ok(stateFiles.some((f) => f.endsWith(".ybin")), stateFiles.join(","));
  assert.ok(stateFiles.some((f) => f.endsWith(".blame.json")), stateFiles.join(","));
  assert.deepEqual(stateFiles.filter((f) => f.endsWith(".tmp")), []);
  const savedBlame = JSON.parse(await fsp.readFile(
    path.join(sc.state, stateFiles.find((f) => f.endsWith(".blame.json"))), "utf8"));
  assert.deepEqual(savedBlame.authors, ["pier", "pier", null]);
  assert.deepEqual((await blame(sc.base, "Note")).body.authors, ["pier", "pier", null]);
  c2 = await connect(sc.base, "Note", { "x-forwarded-preferred-username": "pier" });
  await waitFor(() => c2.text.toString().startsWith("Line one. (pier)\nLine two. (pier)"));
  assert.deepEqual((await blame(sc.base, "Note")).body.authors, ["pier", "pier", null]);
  await c2.close();
  const disk = await fsp.readFile(path.join(sc.space, "Note.md"), "utf8");
  assert.equal(disk, "Line one. (pier)\nLine two. (pier)\n");
});

test("blame route and socket admit only SilverBullet rw", async (t) => {
  const sc = await startSidecar();
  t.after(() => sc.stop());
  await sc.writeDisk("Secret", "one\ntwo\n");
  const ok = await blame(sc.base, "Secret");
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.authors, [null, null, null]);
  const ro = await blame(sc.base, "Secret", { cookie: "ro=1" });
  assert.equal(ro.status, 403);
  assert.equal(ro.body.error, "forbidden");
  const bad = await fetch(`${sc.base}/.live/blame/${encodeURIComponent("../escape")}`);
  assert.equal(bad.status, 400);

  // A read-only caller cannot open the room either.
  await assert.rejects(connect(sc.base, "Secret", { cookie: "ro=1" }));
});

test("no agent caret when nobody is watching the page", async (t) => {
  const sc = await startSidecar({ LIVE_ROOM_IDLE_MS: "5000", LIVE_AGENT_HOLD_MS: "800" });
  t.after(() => sc.stop());
  let c2;
  t.after(async () => { await c2?.close().catch(() => {}); });
  await sc.writeDisk("Quiet", "one\n");
  const c1 = await connect(sc.base, "Quiet", { "x-forwarded-preferred-username": "pier" });
  await c1.close();
  await sleep(80);
  await sc.writeDisk("Quiet", "one changed\n");
  await sleep(200);
  c2 = await connect(sc.base, "Quiet", { "x-forwarded-preferred-username": "pier" });
  await waitFor(() => c2.text.toString() === "one changed\n");
  assert.equal(agentState(c2.awareness), null);
  assert.deepEqual((await blame(sc.base, "Quiet")).body.authors, ["agent", null]);
  await c2.close();
});
