#!/usr/bin/env python3
"""Offline persistence (y-indexeddb) + epoch rebase, against the A2 harness on :3490."""
import sys, json, time, random, hashlib, subprocess, os
sys.path.insert(0, "/home/pier/personal/github/pc-host/tools/verification-browser")
import soft_authn as SA, cdp
PAGE = "IdbTest-%04d" % random.randint(0, 9999)
BASE = "http://127.0.0.1:3490/api/v1/plugins/sb-live/http/?page=" + PAGE
MD = "/data/tmp/sb-live/a2local/space/%s.md" % PAGE
STATEF = "/data/tmp/sb-live/a2local/state/%s.ybin" % hashlib.sha256(PAGE.encode()).hexdigest()[:32]
ctx = {}; S = {}; tid = {}
def bc(m, p=None): return cdp._browser_call(m, p or {})
def open_tab(n, c, who):
    t = bc("Target.createTarget", {"url": BASE + "&as=" + who, "browserContextId": c, "background": True})["targetId"]
    tid[n] = t; time.sleep(0.4)
    S[n] = SA.Session({x["id"]: x for x in cdp.targets()}[t]); S[n].send("Network.enable", {})
import urllib.request
def alive():
    try: urllib.request.urlopen("http://127.0.0.1:%d/json/version" % cdp.PORT, timeout=3).read(); return True
    except Exception: return False
def step(name):
    ok = alive(); print("step", name, "browser alive" if ok else "BROWSER NOT ANSWERING", flush=True)
    if not ok: raise SystemExit("browser hung at " + name)
def ev(n, e):
    for i in range(4):
        try: return S[n].eval(e, await_promise=True, timeout=5)
        except RuntimeError as x:
            if "Internal error" not in str(x) or i == 3: raise
            print("  eval retry", n, flush=True); time.sleep(0.4)
def txt(n): return ev(n, "window.sbLive && sbLive.view ? sbLive.view.state.doc.toString() : null")
def wait(pred, t=15):
    t0 = time.time()
    while time.time() - t0 < t:
        try:
            if pred(): return round(time.time() - t0, 2)
        except Exception: pass
        time.sleep(0.1)
    return None
def synced(n): return ev(n, "!!(window.sbLive && sbLive.provider && sbLive.provider.synced && sbLive.provider.wsconnected && sbLive.view)")
def typ(n, s):
    ev(n, "(() => { const v = sbLive.view; v.focus(); v.dispatch({selection:{anchor:v.state.doc.length}}); })()")
    S[n].send("Input.insertText", {"text": s})
def offline(n, on):
    S[n].send("Network.emulateNetworkConditions", {"offline": on, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1})
    if on: ev(n, "sbLive.provider.ws && sbLive.provider.ws.close()")
R = {"page": PAGE}
try:
    for n, who in (("A", "alice"), ("B", "bob")):
        ctx[n] = bc("Target.createBrowserContext")["browserContextId"]; open_tab(n, ctx[n], who)
    step("boot")
    R["boot_s"] = {n: wait(lambda n=n: synced(n)) for n in ("A", "B")}
    typ("A", "hello "); wait(lambda: "hello" in (txt("B") or ""))
    step("t1")
    # T1: A offline, both type, A's tab closes, A reopens online
    offline("A", True); time.sleep(0.5)
    typ("A", "[A-off]"); typ("B", "[B-on]"); time.sleep(0.8)
    R["t1_while_offline_B_sees_A"] = "[A-off]" in (txt("B") or "")
    step("close A"); cdp.close_target(tid["A"]); time.sleep(0.5); step("reopen")
    open_tab("A2", ctx["A"], "alice")
    R["t1_reopen_s"] = wait(lambda: synced("A2") and txt("A2") == txt("B") and "[A-off]" in txt("B"))
    a, b = txt("A2"), txt("B")
    R["t1"] = {"equal": a == b, "A_off": a.count("[A-off]"), "B_on": a.count("[B-on]"), "hello": a.count("hello"),
               "disk_eq": wait(lambda: open(MD).read() == b, 3) is not None, "text": a}
    step("t2"); print(json.dumps(R), flush=True)
    # T2: A2 offline types; the server loses its state (state file deleted, restart); both come back
    offline("A2", True); time.sleep(0.5); typ("A2", "[A-off2]"); time.sleep(0.8)
    subprocess.run(["systemctl", "--user", "stop", "pc-sblive-a2h"], check=True)
    os.remove(STATEF)
    subprocess.run(["bash", "/data/tmp/sb-live/a2h.sh"], check=True)
    R["t2_B_rebased_s"] = wait(lambda: ev("B", "!!sbLive.rebased") and synced("B"), 20)
    R["t2_B_rebased"] = ev("B", "sbLive.rebased || null")
    step("A2 online"); offline("A2", False)
    R["t2_A_back_s"] = wait(lambda: synced("A2") and txt("A2") == txt("B") and "[A-off2]" in txt("B"), 30)
    a, b = txt("A2"), txt("B")
    R["t2_A_rebased"] = ev("A2", "sbLive.rebased || null")
    R["t2"] = {"equal": a == b, "A_off2": a.count("[A-off2]"), "A_off": a.count("[A-off]"), "B_on": a.count("[B-on]"), "hello": a.count("hello"),
               "disk_eq": wait(lambda: open(MD).read() == b, 3) is not None, "text": a}
finally:
    print(json.dumps(R, indent=1), flush=True)
    for t in tid.values():
        try: cdp.close_target(t)
        except Exception: pass
    for c in ctx.values():
        try: bc("Target.disposeBrowserContext", {"browserContextId": c})
        except Exception: pass
