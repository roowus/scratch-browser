#!/usr/bin/env python3 -I
# usage: python3 -I analyze-project.py <project.json>   (treats the file as untrusted data; only json-parses it)
import json, sys, collections
d = json.load(open(sys.argv[1]))
T = d['targets']
print('targets', len(T), 'extensions', d.get('extensions'), 'meta', d.get('meta'))
ops = collections.Counter(); per = {}
procs = []
for t in T:
    c = collections.Counter()
    for bid, b in t['blocks'].items():
        if isinstance(b, list): c['<reporter-literal>'] += 1; continue
        c[b['opcode']] += 1
        if b['opcode'] == 'procedures_definition':
            proto = t['blocks'][b['inputs']['custom_block'][1]]
            pc = proto['mutation']['proccode']; warp = proto['mutation'].get('warp')
            procs.append((t['name'], pc, warp, bid))
    per[t['name']] = (c, t)
    ops.update(c)
cat = collections.Counter()
for o, n in ops.items(): cat[o.split('_')[0]] += n
print('\nblocks by category', dict(cat.most_common()), 'total', sum(ops.values()))
print('\nTOP opcodes'); [print(' ', o, n) for o, n in ops.most_common(45)]
print('\npen_*:', {o: n for o, n in ops.items() if o.startswith('pen_')})
print('stamp/clone ops:', {o: n for o, n in ops.items() if 'clone' in o or 'stamp' in o})
print('\nsprites:')
for name, (c, t) in per.items():
    sz = []
    print(f"  {name!r:40} stage={t['isStage']} blocks={sum(c.values())} costumes={len(t['costumes'])} vars={len(t['variables'])} lists={len(t['lists'])} size={t.get('size')} visible={t.get('visible')}")
print('\ncostumes:')
tot = collections.Counter()
for name, (c, t) in per.items():
    for co in t['costumes']:
        tot[co['dataFormat']] += 1
        if len(t['costumes']) < 8 or co is t['costumes'][0]:
            print('  ', name, co['name'], co['dataFormat'], co.get('bitmapResolution'), co.get('rotationCenterX'), co.get('rotationCenterY'))
print('costume formats', dict(tot))
print('\ncloud vars:')
for name, (c, t) in per.items():
    for k, v in t['variables'].items():
        if len(v) > 2 and v[2]: print('  CLOUD', v[0])
print('\nlists (name, len):')
for name, (c, t) in per.items():
    for k, v in t['lists'].items(): print('  ', name, v[0], len(v[1]))
print('\nprocedures (warp?):')
for p in procs: print('  ', p[0], '|', p[1], '| warp=', p[2])
print('\ncomments:')
for name, (c, t) in per.items():
    for k, cm in t['comments'].items():
        txt = cm['text']
        print('  ', name, cm.get('blockId'), txt[:400].replace('\n', ' / '))
