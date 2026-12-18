import sys, statistics; sys.path.insert(0,'/data/tmp/sb-live'); from drv import *
# usage: t_lat.py <typer> <watcher,...> [nchars] [interval_s]
typer = sys.argv[1]; watchers = sys.argv[2].split(','); N = int(sys.argv[3]) if len(sys.argv)>3 else 80; IV = float(sys.argv[4]) if len(sys.argv)>4 else 0.05
attach([typer]+watchers)
INSTALL = """(() => { window.__lat = []; const y = sbLive.ytext; const v = client.editorView;
  const base = v.state.doc.length; window.__base = base;
  if (window.__latObs) y.unobserve(window.__latObs);
  window.__latObs = () => { const t = performance.timeOrigin + performance.now(); queueMicrotask(()=>{}); window.__lat.push([client.editorView.state.doc.length, t]); };
  y.observe(window.__latObs); return base; })()"""
for n in [typer]+watchers: ev(n, INSTALL)
t = text(typer); focus(typer, len(t))
for i in range(N):
    typ(typer, 'xyzw'[i%4]); time.sleep(IV)
time.sleep(1.5)
def firsts(n):
    d = {}
    for L, ts in ev(n, "window.__lat"):
        d.setdefault(L, ts)
    return d
A = firsts(typer); res = {}
for w in watchers:
    W = firsts(w); lats = sorted(W[L]-A[L] for L in A if L in W)
    res[w] = {'n': len(lats), 'missing': len([L for L in A if L not in W]), 'p50_ms': round(statistics.median(lats),1),
      'p95_ms': round(lats[int(0.95*(len(lats)-1))],1), 'max_ms': round(lats[-1],1)}
res['equal'] = len(set(text(n) for n in [typer]+watchers)) == 1
print(json.dumps(res))
close()
