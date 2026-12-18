import sys; sys.path.insert(0,'/data/tmp/sb-live'); from drv import *
names = ['A','B','C']; attach(names)
for i, n in enumerate(names): focus(n, 3 + 12*i); typ(n, ''); 
time.sleep(0.8)
print(json.dumps({n: {'carets': ev(n, "document.querySelectorAll('.cm-ySelectionCaret').length"), 'labels': ev(n, "[...document.querySelectorAll('.cm-ySelectionInfo')].map(e=>e.innerText)"),
  'aw_cursors': ev(n, "[...sbLive.provider.awareness.getStates().values()].filter(s=>s.cursor).length")} for n in names}))
for n in names: shot(n, '/data/tmp/sb-live/shot-%s-carets.png' % n)
close()
