// Local stand-in for bb's plugin host (lab only): mounts bb-plugin/server.ts's routes
// at /api/v1/plugins/sb-live/http/* on http://127.0.0.1:$PORT. Identity for the
// X-Forwarded-Preferred-Username header comes from an "as" cookie (?as=<name> sets it).
import http from "node:http";
import { WebSocketServer } from "ws";
const PORT = +(process.env.PORT || 3490);
const PREFIX = "/api/v1/plugins/sb-live/http";
const routes = new Map(); const sockets = new Map();
const bb = {
  storage: { experimental_directory: () => process.env.PLUGIN_DIR || "/data/tmp/sb-live/a2local" },
  http: {
    route: (m, p, h) => routes.set(m + " " + p, h),
    experimental_websocket: (p, h) => sockets.set(p, h),
  },
};
const plugin = (await import(new URL("../server.ts", import.meta.url))).default;
plugin(bb);
const asOf = (req) => (/(?:^|; )as=([^;]+)/.exec(req.headers.cookie || "") || [])[1];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.searchParams.get("as")) res.setHeader("set-cookie", "as=" + u.searchParams.get("as") + "; Path=/");
  const sub = u.pathname.startsWith(PREFIX) ? u.pathname.slice(PREFIX.length) || "/" : null;
  const h = sub && routes.get(req.method + " " + sub);
  if (!h) { res.writeHead(404); return res.end("no route"); }
  const headers = new Headers(); for (const [k, v] of Object.entries(req.headers)) headers.set(k, String(v));
  const who = u.searchParams.get("as") || asOf(req); if (who) headers.set("x-forwarded-preferred-username", who);
  const r = await h({ req: { raw: new Request("http://x" + req.url, { headers }) } });
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, "http://x");
  const sub = u.pathname.startsWith(PREFIX) ? u.pathname.slice(PREFIX.length) : null;
  const h = sub && sockets.get(sub);
  if (!h) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    const headers = new Headers(); for (const [k, v] of Object.entries(req.headers)) headers.set(k, String(v));
    const hs = h({ request: null, url: u, headers });
    const sock = { send: (d) => ws.send(d), close: (c, r) => ws.close(c, r), get readyState() { return ws.readyState; } };
    const opened = Promise.resolve(hs.onOpen?.(sock));
    ws.on("message", async (d, bin) => { await opened; hs.onMessage?.(sock, bin ? new Uint8Array(d) : d.toString()); });
    ws.on("close", (code, reason) => hs.onClose?.(sock, { code, reason: String(reason) }));
    ws.on("error", (e) => hs.onError?.(sock, e));
  });
});
server.listen(PORT, "127.0.0.1", () => console.log("harness on", PORT));
