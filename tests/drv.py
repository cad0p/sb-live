"""Shared helpers: attach to the tabs in tabs.json."""
import base64, json, os, sys, time
# The CDP helper this lab script drives. Point SB_LIVE_BROWSER at a checkout of it.
sys.path.insert(0, os.environ.get("SB_LIVE_BROWSER", "."))
import soft_authn as SA, cdp
DB = json.load(open("/data/tmp/sb-live/tabs.json"))
_tg = {t["id"]: t for t in cdp.targets()}
S = {}
def attach(names):
    for n in names:
        S[n] = SA.Session(_tg[DB[n]["target"]])
    return S
def ev(n, e, **k): return S[n].eval(e, **k)
def shot(n, path):
    r = S[n].send("Page.captureScreenshot", {"format": "png"})
    open(path, "wb").write(base64.b64decode(r["data"]))
def key(n, k, code, vk, mods=0):
    for t in ("rawKeyDown", "keyUp"):
        S[n].send("Input.dispatchKeyEvent", {"type": t, "key": k, "code": code, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk, "modifiers": mods})
def typ(n, s): S[n].send("Input.insertText", {"text": s})
def focus(n, pos=None):
    ev(n, "document.querySelector('.cm-content').focus()")
    if pos is not None:
        ev(n, "client.editorView.dispatch({selection:{anchor:%d}})" % pos)
def text(n): return ev(n, "client.editorView.state.doc.toString()")
def close():
    for s in S.values(): s.close(keep_target=True)
