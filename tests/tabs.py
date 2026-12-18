#!/usr/bin/env python3
"""tabs.py open <name> <url> [...more names]: one fresh BrowserContext + tab per name (separate cookie jars).
   tabs.py close: close every tab/context recorded in tabs.json."""
import json, os, sys, time
sys.path.insert(0, "/home/pier/personal/github/pc-host/tools/verification-browser")
import cdp
F = "/data/tmp/sb-live/tabs.json"
db = json.load(open(F)) if os.path.exists(F) else {}
if sys.argv[1] == "open":
    url = sys.argv[3]
    for name in sys.argv[2].split(","):
        ctx = cdp._browser_call("Target.createBrowserContext")["browserContextId"]
        tid = cdp._browser_call("Target.createTarget", {"url": url, "browserContextId": ctx, "background": True})["targetId"]
        db[name] = {"ctx": ctx, "target": tid, "url": url}
        print(name, tid, ctx, flush=True)
    json.dump(db, open(F, "w"), indent=1)
elif sys.argv[1] == "close":
    for name, r in list(db.items()):
        if len(sys.argv) > 2 and name not in sys.argv[2].split(","): continue
        dispose = lambda c: cdp._browser_call("Target.disposeBrowserContext", {"browserContextId": c})
        for fn, arg in ((cdp.close_target, r["target"]), (dispose, r["ctx"])):
            try: fn(arg)
            except Exception as e: print("close", name, str(e)[:80])
        db.pop(name); print("closed", name)
    json.dump(db, open(F, "w"), indent=1)
