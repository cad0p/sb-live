#!/usr/bin/env python3
"""ev.py <target> <js|@file> [nav-url]: evaluate (awaiting promises) in a tab, print JSON."""
import json, sys, time
sys.path.insert(0, "/home/pier/personal/github/pc-host/tools/verification-browser")
import soft_authn as SA, cdp
tid = sys.argv[1]; src = sys.argv[2]
if src.startswith("@"): src = open(src[1:]).read()
tg = {t["id"]: t for t in cdp.targets()}
s = SA.Session(tg[tid])
if len(sys.argv) > 3:
    s.send("Page.navigate", {"url": sys.argv[3]}); time.sleep(float(sys.argv[4]) if len(sys.argv)>4 else 6)
print(json.dumps(s.eval(src, await_promise=True, timeout=60), indent=1)[:6000], flush=True)
s.close(keep_target=True)
