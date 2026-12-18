import sys; sys.path.insert(0,'/data/tmp/sb-live'); from drv import *
names = ['A','B','C']; attach(names)
MD = '/data/tmp/sb-live/space/Live Test.md'
R = {}
def settle(s=1.2): time.sleep(s)
def same(): ts = [text(n) for n in names]; return len(set(ts)) == 1, ts[0]
# carets: each tab should see the other two
for n in names: focus(n, 5)
settle(0.5)
R['carets'] = {n: ev(n, "document.querySelectorAll('.cm-ySelectionCaret').length") for n in names}
R['labels_A'] = ev('A', "[...document.querySelectorAll('.cm-ySelectionInfo')].map(e=>e.innerText)")
R['presence_A'] = ev('A', "document.getElementById('sb-live-presence').innerText")
# 1. same line, same position, interleaved
t = text('A'); p = t.index('Line one.') + len('Line one.')
for n in names: focus(n, p)
sa, sb, sc = 'AAAAAAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBBBBBB', 'CCCCCCCCCCCCCCCCCCCC'
for i in range(20):
    typ('A', sa[i]); typ('B', sb[i]); typ('C', sc[i])
settle()
ok, final = same(); disk = open(MD).read()
R['sameline'] = {'equal': ok, 'A': final.count('A')-t.count('A'), 'B': final.count('B')-t.count('B'), 'C': final.count('C')-t.count('C'),
  'disk_eq': disk == final, 'line': [l for l in final.split('\n') if l.startswith('Line one.')][0][:90]}
# 2. offline B, both write, reconnect
ev('B', "sbLive.provider.disconnect()"); settle(0.3)
R['offline_badge_B'] = ev('B', "document.getElementById('sb-live-presence').innerText.split('\\n')[0]")
t = text('A'); focus('A', t.index('Line two.')); focus('B', t.index('Line two.'))
typ('A', '[A-online] '); typ('B', '[B-offline] ')
settle(0.5)
R['while_offline'] = {'A_sees_B': '[B-offline]' in text('A'), 'disk_has_B': '[B-offline]' in open(MD).read()}
t0 = time.time(); ev('B', "sbLive.provider.connect()")
while time.time()-t0 < 10 and '[B-offline]' not in text('A'): time.sleep(0.02)
R['reconnect_s'] = round(time.time()-t0, 2)
settle(); ok, final = same()
R['after_reconnect'] = {'equal': ok, 'both': '[A-online]' in final and '[B-offline]' in final, 'disk_eq': open(MD).read() == final}
# 3. external write to the .md (an agent) while A types
focus('A', len(text('A')))
d = open(MD).read()
open(MD, 'w').write(d.replace('# Live test', '# Live test (edited on disk)'))
for ch in ' typing-during-disk-write': typ('A', ch); time.sleep(0.02)
settle(1.5)
ok, final = same()
R['disk_merge'] = {'equal': ok, 'has_disk_edit': '(edited on disk)' in final, 'has_typing': 'typing-during-disk-write' in final, 'disk_eq': open(MD).read() == final}
print(json.dumps(R, indent=1))
for n in names: shot(n, '/data/tmp/sb-live/shot-%s-stress.png' % n)
close()
