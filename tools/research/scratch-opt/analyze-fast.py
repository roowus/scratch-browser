#!/usr/bin/env python3 -I
# usage: python3 -I analyze-fast.py <project.json>   (untrusted data: json-parse only, never executed)
# Prints optimisation-relevant structure: procedures (warp or not, size, if-depth), hat blocks, dispatch shape, data access.
import json, sys, collections
d = json.load(open(sys.argv[1]))
for t in d['targets']:
    B = {k: v for k, v in t['blocks'].items() if isinstance(v, dict)}
    if not B: continue
    procs = {}
    for k, b in B.items():
        if b['opcode'] == 'procedures_definition':
            proto = B[b['inputs']['custom_block'][1]]
            procs[k] = (proto['mutation']['proccode'], proto['mutation'].get('warp'))
    def size(k, seen=None):
        n = 0; stack = [k]
        while stack:
            x = stack.pop()
            if x is None or x not in B: continue
            n += 1; b = B[x]
            stack.append(b.get('next'))
            for _, v in b['inputs'].items():
                for e in v[1:2] + v[2:3]:
                    if isinstance(e, str): stack.append(e)
        return n
    sizes = sorted(((size(k), pc, w) for k, (pc, w) in procs.items()), reverse=True)
    nw = sum(1 for _, _, w in sizes if w in ('true', True))
    print(f"== {t['name']}: blocks={len(B)} procs={len(procs)} warp={nw} nowarp={len(procs)-nw}")
    for s, pc, w in sizes[:8]: print(f"   proc {pc[:48]!r:52} warp={w} blocks~{s}")
    hats = collections.Counter(b['opcode'] for b in B.values() if b['opcode'].startswith('event_when') or b['opcode'] == 'control_start_as_clone')
    print('   hats', dict(hats))
    # if-chains: control_if whose condition is `var == const` and which is followed by another such if (flat dispatch)
    flat = 0; longest = 0
    for k, b in B.items():
        if b['opcode'] == 'control_if' and not (b.get('parent') and B.get(b['parent'], {}).get('opcode') == 'control_if' and B[b['parent']].get('next') == k):
            n = 0; x = k
            while x and B.get(x, {}).get('opcode') == 'control_if':
                n += 1; x = B[x].get('next')
            longest = max(longest, n)
            if n >= 4: flat += 1
    print(f'   flat if-chains >=4: {flat}, longest flat chain {longest}; if_else {sum(1 for b in B.values() if b["opcode"]=="control_if_else")}')
    c = collections.Counter(b['opcode'] for b in B.values())
    print('   loops', {o: c[o] for o in ('control_repeat', 'control_repeat_until', 'control_forever', 'control_while', 'control_for_each') if c[o]})
    print('   list ops', {o: c[o] for o in c if o.startswith('data_') and 'list' in o})
    print('   string ops', {o: c[o] for o in ('operator_join', 'operator_letter_of', 'operator_length', 'operator_contains') if c[o]})
    print('   lists', {n: len(v[1]) for n, v in list(t['lists'].items())[:12]})
