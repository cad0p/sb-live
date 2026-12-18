import sys; sys.path.insert(0,'/data/tmp/sb-live'); from drv import *
attach(['A','B'])
t = text('A'); i1 = t.index('Line one.') + len('Line one.'); i2 = t.index('Line two.') + len('Line two.')
focus('A', i1); focus('B', i2)
for ch in ' alpha from A':
    typ('A', ch); time.sleep(0.03)
for ch in ' beta from B':
    typ('B', ch); time.sleep(0.03)
time.sleep(1.0)
ta, tb = text('A'), text('B')
disk = open('/data/tmp/sb-live/space/Live Test.md').read()
res = {'same': ta == tb, 'A_has_both': 'alpha from A' in ta and 'beta from B' in ta, 'disk_eq': disk == ta,
  'carets_A': ev('A', "document.querySelectorAll('.cm-ySelectionCaret').length"),
  'carets_B': ev('B', "document.querySelectorAll('.cm-ySelectionCaret').length"),
  'label_B': ev('B', "[...document.querySelectorAll('.cm-ySelectionInfo')].map(e=>e.innerText)"),
  'tail': ta[-80:]}
print(json.dumps(res, indent=1))
shot('A', '/data/tmp/sb-live/shots-A-basic.png'); shot('B', '/data/tmp/sb-live/shots-B-basic.png')
close()
