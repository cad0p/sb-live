// sb-live app shell: a CLASSIC service worker (not type:"module") scoped to the
// plugin route, so a reload while offline still opens the editor. The page's edits
// are kept by y-indexeddb; this only keeps the two files that render the editor.
//
// Classic on purpose: Chrome fetches a module service-worker script without the
// cookie, and the slice's home gate (oauth2-proxy) answers a cookie-less request
// with a redirect, which register() refuses. A classic script is fetched with the
// cookie, so it needs no gate exception (measured on the local gate replica).
//
// Policy, deliberately narrow:
//  - Only GET navigations to the scope root (the editor page, any ?page=) and
//    editor.js are handled. /me, /pages, /room, /ws and anything else go straight
//    to the network, so no API answer and no page content is ever cached here.
//  - Network first: online, the latest code is served and refreshes the cache.
//    Only a network failure falls back to the cached copy.
//  - Only a plain 200 from this origin is stored. A redirect (expired sign-in
//    sends the browser to the IdP) is passed through untouched and never cached.
const CACHE = "sb-live-shell-v1";
const scope = new URL(self.registration.scope);
const keyFor = (url) => {
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return null;
  const rel = url.pathname.slice(scope.pathname.length);
  if (rel === "") return new URL("./", scope).href;
  if (rel === "editor.js") return new URL("./editor.js", scope).href;
  return null;
};
self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    for (const k of ["./", "./editor.js"]) {
      try {
        const res = await fetch(new URL(k, scope), { credentials: "same-origin", redirect: "manual", cache: "no-store" });
        if (res.ok && res.type === "basic") await c.put(new URL(k, scope).href, res);
      } catch { /* offline at install: the first online load fills it */ }
    }
    await self.skipWaiting();
  })());
});
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("sb-live-shell-") && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const key = keyFor(url);
  if (!key) return;
  if (key.endsWith("/") && req.mode !== "navigate") return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok && res.type === "basic" && !res.redirected) {
        const c = await caches.open(CACHE); await c.put(key, res.clone());
      }
      return res;
    } catch (err) {
      const hit = await (await caches.open(CACHE)).match(key);
      if (hit) return hit;
      throw err;
    }
  })());
});
