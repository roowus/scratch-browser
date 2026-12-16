#!/usr/bin/env python3 -I
# usage: python3 -I dump-scripts.py project.json <sprite name> [--pen]   pretty-prints scripts as indented pseudo-code
import json, sys
d = json.load(open(sys.argv[1])); name = sys.argv[2]
t = next(x for x in d['targets'] if x['name'] == name)
B = t['blocks']; V = {}
for tt in d['targets']:
    for k, v in tt['variables'].items(): V[k] = v[0]
    for k, v in tt['lists'].items(): V[k] = v[0]
def inp(i, depth=0):
    if i is None: return '?'
    k = i[0]; v = i[1]
    if isinstance(v, str) and v in B: return '(' + expr(v) + ')'
    if isinstance(v, list):
        if v[0] in (12, 13): return V.get(v[2], v[1]) if v[0] == 12 else 'LIST:' + v[1]
        return repr(v[1])
    return repr(v)
def expr(bid):
    b = B[bid]; o = b['opcode']; I = b['inputs']; F = b['fields']
    if o == 'argument_reporter_string_number' or o == 'argument_reporter_boolean': return '$' + F['VALUE'][0]
    if o == 'data_itemoflist': return F['LIST'][0] + '[' + inp(I['INDEX']) + ']'
    if o == 'data_lengthoflist': return 'len ' + F['LIST'][0]
    if o == 'operator_mathop': return F['OPERATOR'][0] + ' ' + inp(I['NUM'])
    sym = {'operator_add': '+', 'operator_subtract': '-', 'operator_multiply': '*', 'operator_divide': '/', 'operator_mod': 'mod', 'operator_gt': '>', 'operator_lt': '<', 'operator_equals': '=', 'operator_and': 'and', 'operator_or': 'or', 'operator_join': 'join', 'operator_contains': 'contains', 'operator_letter_of': 'letter_of'}
    if o in sym:
        ks = list(I.keys())
        return f' {sym[o]} '.join(inp(I[k]) for k in ks)
    if o == 'operator_round': return 'round ' + inp(I['NUM'])
    if o == 'operator_not': return 'not ' + inp(I['OPERAND'])
    if o == 'sensing_keypressed': return 'keypressed ' + inp(I['KEY_OPTION'])
    if o == 'sensing_keyoptions': return F['KEY_OPTION'][0]
    if o == 'sensing_timer': return 'timer'
    return o + '{' + ','.join(f'{k}={inp(v)}' for k, v in I.items()) + ',' + ','.join(f'{k}={v[0]}' for k, v in F.items()) + '}'
def stack(bid, ind):
    while bid:
        b = B[bid]; o = b['opcode']; I = b['inputs']; F = b['fields']; p = '  ' * ind
        if o == 'procedures_call':
            args = ', '.join(inp(v) for v in I.values())
            print(p + 'CALL ' + b['mutation']['proccode'] + ' <' + args + '>')
        elif o == 'data_setvariableto': print(p + F['VARIABLE'][0] + ' = ' + inp(I['VALUE']))
        elif o == 'data_changevariableby': print(p + F['VARIABLE'][0] + ' += ' + inp(I['VALUE']))
        elif o == 'data_addtolist': print(p + F['LIST'][0] + '.add ' + inp(I['ITEM']))
        elif o == 'data_replaceitemoflist': print(p + F['LIST'][0] + '[' + inp(I['INDEX']) + '] = ' + inp(I['ITEM']))
        elif o == 'data_deletealloflist': print(p + F['LIST'][0] + '.clear')
        elif o == 'control_if': print(p + 'if ' + inp(I['CONDITION'])); stack(I.get('SUBSTACK', [0, None])[1], ind + 1)
        elif o == 'control_if_else':
            print(p + 'if ' + inp(I['CONDITION'])); stack(I.get('SUBSTACK', [0, None])[1], ind + 1)
            print(p + 'else'); stack(I.get('SUBSTACK2', [0, None])[1], ind + 1)
        elif o == 'control_repeat': print(p + 'repeat ' + inp(I['TIMES'])); stack(I['SUBSTACK'][1], ind + 1)
        elif o == 'control_repeat_until': print(p + 'repeat until ' + inp(I['CONDITION'])); stack(I.get('SUBSTACK', [0, None])[1], ind + 1)
        elif o == 'control_forever': print(p + 'forever'); stack(I['SUBSTACK'][1], ind + 1)
        elif o == 'procedures_definition':
            print('\nDEFINE ' + B[I['custom_block'][1]]['mutation']['proccode'] + '  args=' + B[I['custom_block'][1]]['mutation']['argumentnames'])
        elif o.startswith('event_when'): print('\nWHEN ' + o + ' ' + ','.join(str(v[0]) for v in F.values()))
        else: print(p + o + ' {' + ','.join(f'{k}={inp(v)}' for k, v in I.items()) + '} ' + ','.join(f'{k}={v[0]}' for k, v in F.items()))
        bid = b['next']
for bid, b in B.items():
    if not isinstance(b, list) and b.get('topLevel'): stack(bid, 0)
