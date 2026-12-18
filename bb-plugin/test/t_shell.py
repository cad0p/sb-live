#!/usr/bin/env python3
"""App-shell service worker: a reload with the server unreachable still opens the editor
with this device's edits, and they merge when the server is back. Against the A2 harness
(:3490, restarted by a2h.sh). Run on a PRIVATE browser: CDP_PORT=<n> (agent-browser.sh start --port auto)."""
import sys, json, time, random, subprocess, os
sys.path.insert(0, "/home/pier/personal/github/pc-host/tools/verification-browser")
import soft_authn as SA, cdp
HERE = os.path.dirname(os.path.abspath(__file__))
PAGE = "test-shell-%04d" % random.randint(0, 9999)
ROOT = "http://127.0.0.1:3490/api/v1/plugins/sb-live/http/"
MD = "/data/tmp/sb-live/a2local/space/%s.md" % PAGE
def bc(m, p=None): return cdp._browser_call(m, p or {})
S = {}; tid = {}; ctx = {}
def attach(n, t):
    tid[n] = t; S[n] = SA.Session({x["id"]: x for x in cdp.targets()}[t]); S[n].send("Network.enable", {})
def ev(n, e):
    for i in range(6):
        try: return S[n].eval(e, await_promise=True, timeout=8)
        except RuntimeError as x:
            if i == 5: raise
            time.sleep(0.5)
def wait(pred, t=15):
    t0 = time.time()
    while time.time() - t0 < t:
        try:
            if pred(): return round(time.time() - t0, 2)
        except Exception: pass
        time.sleep(0.1)
    return None
def txt(n): return ev(n, "window.sbLive && sbLive.view ? sbLive.view.state.doc.toString() : null")
def synced(n): return ev(n, "!!(window.sbLive && sbLive.provider && sbLive.provider.synced && sbLive.provider.wsconnected && sbLive.view)")
def typ(n, s):
    ev(n, "(() => { const v = sbLive.view; v.focus(); v.dispatch({selection:{anchor:v.state.doc.length}}); })()")
    S[n].send("Input.insertText", {"text": s})
def harness(up):
    if up: subprocess.run(["bash", os.path.join(HERE, "a2h.sh")], check=True)
    else: subprocess.run(["systemctl", "--user", "stop", "pc-sblive-a2h"], check=True)
R = {"page": PAGE}
try:
    harness(True)
    ctx["A"] = bc("Target.createBrowserContext")["browserContextId"]
    attach("A", bc("Target.createTarget", {"url": ROOT + "?page=%s&as=alice" % PAGE, "browserContextId": ctx["A"], "background": True})["targetId"])
    R["boot_s"] = wait(lambda: synced("A"))
    R["sw_controls_s"] = wait(lambda: ev("A", "!!navigator.serviceWorker.controller"), 15)
    typ("A", "online-1 "); time.sleep(0.8)
    R["cache_keys"] = ev("A", "caches.open('sb-live-shell-v1').then(c=>c.keys()).then(k=>k.map(r=>r.url.replace(location.origin,'')))")
    # The server goes away: every request (page, SW, socket) now fails for real.
    harness(False)
    S["A"].send("Page.reload", {"ignoreCache": False})
    R["offline_reload_editor_s"] = wait(lambda: txt("A") is not None, 15)
    R["offline_text_has_online1"] = "online-1" in (txt("A") or "")
    R["offline_badge"] = ev("A", "document.getElementById('presence').innerText.split('\\n')[0]")
    R["offline_me"] = ev("A", "sbLive.me")
    typ("A", "[off-reload]"); time.sleep(0.8)
    R["disk_has_off_before_up"] = os.path.exists(MD) and "[off-reload]" in open(MD).read()
    harness(True)
    R["back_s"] = wait(lambda: synced("A") and os.path.exists(MD) and "[off-reload]" in open(MD).read(), 30)
    ctx["B"] = bc("Target.createBrowserContext")["browserContextId"]
    attach("B", bc("Target.createTarget", {"url": ROOT + "?page=%s&as=bob" % PAGE, "browserContextId": ctx["B"], "background": True})["targetId"])
    wait(lambda: synced("B"))
    a, b = txt("A"), txt("B")
    R["final"] = {"equal": a == b, "online1": a.count("online-1"), "off": a.count("[off-reload]"), "disk_eq": wait(lambda: open(MD).read() == b, 3) is not None, "text": a}
    # No API answer is ever cached: offline, /me must fail rather than come from the SW.
    R["api_not_cached"] = ev("A", "caches.open('sb-live-shell-v1').then(c=>c.keys()).then(k=>k.every(r=>/\\/http\\/(editor\\.js)?$/.test(new URL(r.url).pathname)))")
finally:
    print(json.dumps(R, indent=1), flush=True)
    for t in tid.values():
        try: cdp.close_target(t)
        except Exception: pass
    for c in ctx.values():
        try: bc("Target.disposeBrowserContext", {"browserContextId": c})
        except Exception: pass
    import hashlib
    for f in (MD, "/data/tmp/sb-live/a2local/state/%s.ybin" % hashlib.sha256(PAGE.encode()).hexdigest()[:32]):
        try: os.remove(f)
        except Exception: pass
