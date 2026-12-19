import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUpstream, parseEvent, EventDeduper, MAX_STRING_ARG } from '../src/events.js';

const ev = (id, type, ...args) => ({ id, type, args });

test('empty and nullish input yields no events', () => {
  assert.deepEqual(parseUpstream(''), { events: [] });
  assert.deepEqual(parseUpstream(undefined), { events: [] });
  assert.deepEqual(parseUpstream(null), { events: [] });
});

test('parses every event type', () => {
  const s = ['1,h,1,640,480', '2,a,7', '3,n,example.com', '4,c,10,20', '5,s,10,20,-120', '6,k,enter', '7,t,hi', '8,b'].join('¦');
  assert.deepEqual(parseUpstream(s).events, [
    ev(1, 'h', 1, 640, 480),
    ev(2, 'a', 7),
    ev(3, 'n', 'example.com'),
    ev(4, 'c', 10, 20),
    ev(5, 's', 10, 20, -120),
    ev(6, 'k', 'enter'),
    ev(7, 't', 'hi'),
    ev(8, 'b', ),
  ]);
  assert.deepEqual(parseUpstream('9,f¦10,r¦11,x,800,600').events, [ev(9, 'f'), ev(10, 'r'), ev(11, 'x', 800, 600)]);
});

test('the last argument keeps its commas', () => {
  assert.deepEqual(parseEvent('1,n,https://a.com/?q=1,2,3').args, ['https://a.com/?q=1,2,3']);
  assert.deepEqual(parseEvent('2,t,Hello, world, again').args, ['Hello, world, again']);
  assert.deepEqual(parseEvent('3,k,,').args, [',']); // the comma key
  assert.deepEqual(parseEvent('4,t,').args, ['']);
  assert.deepEqual(parseEvent('5,t,  spaced  ').args, ['  spaced  ']);
  // numeric events: only the first (arity-1) commas split, so a stray comma in the last number is invalid
  assert.equal(parseEvent('6,c,1,2,3'), null);
});

test('arity-0 events ignore trailing junk', () => {
  assert.deepEqual(parseEvent('1,b,whatever,else'), ev(1, 'b'));
  assert.deepEqual(parseEvent('1,r,'), ev(1, 'r'));
});

test('too few args, bad ids and unknown types are dropped', () => {
  for (const bad of ['1,s,1,2', '1,h,1,2', '1,n', '1,t', '1,', '1', ',c,1,2', '0,b', '-3,b', 'x,b', '1.5,b', '1,zz,1', '1,,1', '1,B', ',', '1e3,b', '99999999999999999999,b']) {
    assert.equal(parseEvent(bad), null, bad);
  }
});

test('the claim event: a bare `c` asks for a personal link; `c,x,y` stays the legacy click', () => {
  assert.deepEqual(parseEvent('1,c'), ev(1, 'c'), 'no arguments = the claim (docs/claiming.md)');
  assert.deepEqual(parseUpstream('2,b¦3,c').events, [ev(2, 'b'), ev(3, 'c')]);
  assert.deepEqual(parseEvent('4,c,10,20'), ev(4, 'c', 10, 20), 'the legacy click keeps working');
  assert.deepEqual(parseEvent('4,c,10.6,20.4'), ev(4, 'c', 11, 20), 'click coordinates are still clamped');
  // a ONE-argument `c` (an old malformed click, which the parser used to drop) now parses to [x];
  // the session ignores it (neither a claim nor a clickable pair) -- see the `c` case in live.js.
  assert.deepEqual(parseEvent('5,c,5'), ev(5, 'c', 5));
  assert.equal(parseEvent('5,c,abc,1'), null, 'click arguments are still validated');
  assert.equal(parseEvent('6,c,1,2,3'), null, 'three arguments is still a broken click');
});

test('Object.prototype names are not event types', () => {
  assert.equal(parseEvent('1,constructor'), null);
  assert.equal(parseEvent('1,__proto__,x'), null);
  assert.equal(parseEvent('1,toString'), null);
});

test('bad events do not stop good ones around them', () => {
  const s = 'garbage¦¦1,b¦2,c,x,y¦3,zzz¦4,f¦,,,,';
  assert.deepEqual(parseUpstream(s).events, [ev(1, 'b'), ev(4, 'f')]);
});

test('numeric args are rounded, clamped and validated', () => {
  assert.deepEqual(parseEvent('1,c,10.6,20.4').args, [11, 20]);
  assert.deepEqual(parseEvent('1,c,1e2,-5').args, [100, -5]);
  assert.deepEqual(parseEvent('1,c, 7 , 8 ').args, [7, 8]);
  assert.deepEqual(parseEvent('1,c,999999,-999999').args, [9999, -9999]);
  assert.deepEqual(parseEvent('1,s,0,0,1e9').args, [0, 0, 100000]);
  assert.deepEqual(parseEvent('1,x,0,99999').args, [1, 9999]);
  assert.deepEqual(parseEvent('1,h,1,-3,500').args, [1, 1, 500]);
  for (const bad of ['1,c,NaN,1', '1,c,Infinity,1', '1,c,1e999,1', '1,c,0x10,1', '1,c,,1', '1,c,1 2,3', '1,c,abc,1', '1,a,-', '1,s,1,2,']) {
    assert.equal(parseEvent(bad), null, bad);
  }
});

test('long string args are truncated, huge input is bounded', () => {
  const long = 'a'.repeat(MAX_STRING_ARG + 500);
  assert.equal(parseEvent(`1,n,${long}`).args[0].length, MAX_STRING_ARG);
  const big = '1,b¦'.repeat(100_000);
  assert.doesNotThrow(() => parseUpstream(big));
});

test('non-string input is coerced and never throws', () => {
  assert.deepEqual(parseUpstream(5).events, []);
  assert.deepEqual(parseUpstream({}).events, []);
  assert.deepEqual(parseUpstream(Symbol.iterator).events, []);
  assert.deepEqual(parseUpstream('1,b').events, [ev(1, 'b')]);
});

test('fuzz: random garbage never throws', () => {
  const alphabet = ['1', '2', ',', '¦', 'c', 'n', 't', 'k', 's', 'h', 'x', '-', '.', 'e', ' ', '\n', '0'];
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 5000; i++) {
    let s = '';
    for (let j = Math.floor(rnd() * 40); j > 0; j--) s += alphabet[Math.floor(rnd() * alphabet.length)];
    const { events } = parseUpstream(s);
    for (const e of events) assert.ok(Number.isSafeInteger(e.id) && e.id >= 1);
  }
});

test('deduper passes only new events, sorted by id', () => {
  const d = new EventDeduper();
  assert.deepEqual(d.push('1,b¦2,f').map((e) => e.id), [1, 2]);
  assert.equal(d.highest, 2);
  // rolling snapshot: overlap with what was processed
  assert.deepEqual(d.push('1,b¦2,f¦3,r¦4,r').map((e) => e.id), [3, 4]);
  // identical snapshot again
  assert.deepEqual(d.push('1,b¦2,f¦3,r¦4,r'), []);
  assert.equal(d.highest, 4);
});

test('deduper tolerates dropped writes (gaps) and unordered / duplicated ids', () => {
  const d = new EventDeduper();
  d.push('1,b');
  assert.deepEqual(d.push('3,r¦2,f¦3,r¦5,b').map((e) => e.id), [2, 3, 5]);
  assert.deepEqual(d.push('4,f'), []); // older than highest: ignored
});

test('deduper ignores a snapshot that only has old ids, accepts parsed objects and arrays', () => {
  const d = new EventDeduper();
  d.filter({ events: [ev(10, 'b')] });
  assert.deepEqual(d.filter([ev(9, 'b'), ev(10, 'b')]), []);
  assert.deepEqual(d.filter(parseUpstream('11,b')).map((e) => e.id), [11]);
  assert.deepEqual(d.filter(undefined), []);
});

test('deduper does not advance on invalid events and reset() starts over', () => {
  const d = new EventDeduper();
  assert.deepEqual(d.push('500,c,bad,1'), []);
  assert.equal(d.highest, 0);
  assert.deepEqual(d.push('1,b').map((e) => e.id), [1]);
  d.reset();
  assert.deepEqual(d.push('1,b').map((e) => e.id), [1]);
});

test('ring: `h` carries an optional 4th argument K, `x` an optional 3rd argument last; old projects send neither', () => {
  assert.deepEqual(parseEvent('1,h,1,960,672,3').args, [1, 960, 672, 3]);
  assert.deepEqual(parseEvent('1,h,1,960,672').args, [1, 960, 672]);
  assert.deepEqual(parseEvent('1,h,1,960,672,99').args, [1, 960, 672, 7], 'clamped to the 7 slots 10 cloud variables allow');
  assert.equal(parseEvent('1,h,1,960,672,x'), null);
  assert.equal(parseEvent('1,h,1,960'), null, 'the required arguments are still required');
  assert.deepEqual(parseEvent('2,x,480,336,57').args, [480, 336, 57]);
  assert.deepEqual(parseEvent('2,x,480,336').args, [480, 336]);
  assert.equal(parseEvent('2,x,480'), null);
  assert.deepEqual(parseUpstream('1,h,1,960,672,3¦2,a,1¦3,x,960,672,2').events.map((e) => e.type), ['h', 'a', 'x']);
});

test('mouse move events (m,x,y) parse, clamp and drop garbage', () => {
  assert.deepEqual(parseUpstream('3,m,120,45').events, [{ id: 3, type: 'm', args: [120, 45] }]);
  assert.deepEqual(parseUpstream('4,m,99999,-99999').events[0].args, [9999, -9999]);
  assert.equal(parseUpstream('5,m,abc,2').events.length, 0, 'non-numeric coordinate drops the event');
  assert.equal(parseUpstream('6,m,12').events.length, 0, 'missing coordinate drops the event');
});

test('mouse button events (d,x,y / u,x,y) parse like clicks and arrive in order with moves', () => {
  const evs = parseUpstream('7,d,100,200¦8,m,110,205¦9,m,150,230¦10,u,150,230').events;
  assert.deepEqual(evs.map((e) => [e.type, ...e.args]), [['d', 100, 200], ['m', 110, 205], ['m', 150, 230], ['u', 150, 230]]);
  assert.equal(parseUpstream('11,d,5').events.length, 0, 'missing coordinate drops the event');
});

test('key down / up events (kd,ku) parse with the same key vocabulary as k; garbage is dropped', () => {
  const evs = parseUpstream('20,kd,a¦21,kd,left arrow¦22,kd,!¦23,ku,a¦24,ku,shift').events;
  assert.deepEqual(evs.map((e) => [e.type, ...e.args]), [['kd', 'a'], ['kd', 'left arrow'], ['kd', '!'], ['ku', 'a'], ['ku', 'shift']]);
  assert.equal(parseUpstream('25,kd').events.length, 0, 'missing key drops the event');
  assert.deepEqual(parseUpstream('26,ku,a,b').events[0].args, ['a,b'], 'the last argument keeps its commas (like k): the session maps it to null');
});

test('zoom event (z,percent) parses, rounds and clamps to 25..500', () => {
  assert.deepEqual(parseEvent('3,z,150'), ev(3, 'z', 150));
  assert.deepEqual(parseEvent('3,z,66.7').args, [67]);
  assert.deepEqual(parseEvent('3,z,10').args, [25]);
  assert.deepEqual(parseEvent('3,z,9000').args, [500]);
  assert.equal(parseEvent('3,z'), null, 'missing percent drops the event');
  assert.equal(parseEvent('3,z,abc'), null);
});
