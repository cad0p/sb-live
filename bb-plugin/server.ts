// sb-live as a bb plugin (A2): live co-editing of Markdown pages in a SCRATCH
// folder owned by this plugin (bb.storage.experimental_directory()/space), never
// any other notes. One Y.Doc per open page held in this process, flushed to
// <page>.md; cursor names come from the gate's X-Forwarded-Preferred-Username.
//
//   GET  /api/v1/plugins/sb-live/http/            the editor page
//   GET  /api/v1/plugins/sb-live/http/editor.js   prebundled CodeMirror 6 + Yjs client
//   GET  /api/v1/plugins/sb-live/http/me          { user }
//   GET  /api/v1/plugins/sb-live/http/pages       { pages, limits }
//   WS   /api/v1/plugins/sb-live/http/ws?page=..  y-websocket room
//
// Every route is auth "local": bb's own sign-in (behind the slice's home gate).
// Limits (rooms, sockets per room, page bytes, frame bytes, page count) live in
// core/live-room.mjs DEFAULT_LIMITS and are enforced there and below.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore prebundled ESM (yjs, y-protocols, lib0, fast-diff inlined)
import { createRooms, validPage } from "./vendor/live-room.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDITOR_JS = fs.readFileSync(path.join(HERE, "public", "editor.js"));
const INDEX_HTML = fs.readFileSync(path.join(HERE, "public", "index.html"));
const MAX_SOCKETS = 32; // across all rooms

function who(headers: Headers): string {
  const raw = headers.get("x-forwarded-preferred-username") || headers.get("x-forwarded-user") || "";
  const name = raw.replace(/[^A-Za-z0-9_.@ -]/g, "").slice(0, 40);
  return name || "guest";
}

export default function plugin(bb: any) {
  // bb's per-plugin files dir (<dataDir>/plugins/<id>/files) when this bb has it;
  // older bbs: a folder of our own under the bb user's home. Either way it is
  // this plugin's scratch space and nothing else.
  const dir: string = typeof bb.storage?.experimental_directory === "function"
    ? bb.storage.experimental_directory()
    : path.join(os.homedir(), ".local", "share", "sb-live");
  const log = (...a: unknown[]) => console.log("[sb-live]", ...a);
  const rooms = createRooms({ space: path.join(dir, "space"), state: path.join(dir, "state"), log });
  const L = rooms.limits;
  let sockets = 0;

  const send = (body: BodyInit, type: string) =>
    new Response(body, { headers: { "content-type": type, "cache-control": "no-cache", "x-content-type-options": "nosniff" } });

  bb.http.route("GET", "/", () => send(INDEX_HTML, "text/html; charset=utf-8"));
  bb.http.route("GET", "/editor.js", () => send(EDITOR_JS, "text/javascript; charset=utf-8"));
  bb.http.route("GET", "/me", (c: any) => Response.json({ user: who(c.req.raw.headers) }));
  bb.http.route("GET", "/pages", async () => Response.json({ pages: await rooms.listPages(), limits: L }));

  bb.http.experimental_websocket("/ws", (ctx: any) => {
    const page = ctx.url.searchParams.get("page") || "";
    let room: any = null;
    let conn: any = null;
    let counted = false;
    return {
      async onOpen(sock: any) {
        conn = { send: (m: Uint8Array) => sock.readyState === 1 && sock.send(m), close: (c: number, r: string) => sock.close(c, r) };
        if (!validPage(page)) return sock.close(4400, "bad page name");
        if (sockets >= MAX_SOCKETS) return sock.close(1013, "server busy");
        sockets++; counted = true;
        try {
          if (!rooms.rooms.has(page)) {
            const pages = await rooms.listPages();
            if (!pages.includes(page) && pages.length >= L.maxPages) return sock.close(4413, "too many pages");
          }
          room = await rooms.get(page);
          if (!room.join(conn)) room = null;
        } catch (e: any) {
          log("open refused", page, e.message);
          sock.close(4500, String(e.message).slice(0, 100));
        }
      },
      onMessage(_sock: any, data: any) {
        if (!room || typeof data === "string") return;
        const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
        room.message(conn, u8);
      },
      onClose() {
        if (counted) { sockets--; counted = false; }
        if (room) room.leave(conn);
        room = null;
      },
      onError(_sock: any, e: Error) { log("ws error", page, e.message); },
    };
  });
  log("ready, scratch space", path.join(dir, "space"));
}
