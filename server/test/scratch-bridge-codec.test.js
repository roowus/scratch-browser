// The numeric codec of the Scratch-cloud claim bridge (docs/scratch-bridge.md): everything that
// crosses scratch.mit.edu's cloud must be digits only, 2 per symbol, and every cloud value must
// stay under 256 characters. These tests are the CONTRACT shared by the bridge (writer), the
// project's decoder (scratch/browser/main.gs), and the docs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SYMBOLS, MAX_CLOUD_VALUE, CLAIM_PREFIX, LINK_PREFIX, MIRROR_PREFIX, BUSY_PREFIX,
  encode, decode, isNonce, maxPayloadSymbols, encodeClaimRequest, parseClaimRequest,
  chunkAnswer, parseAnswer, createResponseCollector, encodeBusyAnswer,
} from '../src/scratch-bridge-codec.js';

const NONCE = '12345678';
const TW_LINK = 'turbowarp.org/1452639247?cloud_host=wss%3a%2f%2fscratch-browser.roow.us%2f%3ft%3dAbCdEfGhIjKlMnOpQrStUv';
const MIRROR_LINK = 'scratch-browser.roow.us/play/AbCdEfGhIjKlMnOpQrStUv';

test('symbol table: 74 link symbols, codes 10..83, upper and lower case', () => {
  assert.equal(SYMBOLS.length, 74);
  for (const ch of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789./?:=&-%_+~,') {
    assert.ok(SYMBOLS.includes(ch), `link character ${ch} must be encodable`);
  }
});

test('encode/decode round-trips every link the bridge mints, digits only', () => {
  for (const s of [TW_LINK, MIRROR_LINK, 'claim,12345678', 'a', '', '0/?:=&-%_+~,']) {
    const enc = encode(s);
    assert.match(enc, /^\d*$/, `encoded ${JSON.stringify(s)} is digits only (scratch cloud rule)`);
    assert.equal(enc.length, s.length * 2, 'exactly 2 digits per symbol');
    assert.equal(decode(enc), s);
  }
});

test('every code is 2 digits, zero-padded, in 10..83', () => {
  for (let i = 0; i < SYMBOLS.length; i++) {
    const enc = encode(SYMBOLS[i]);
    assert.equal(enc.length, 2);
    const code = Number(enc);
    assert.ok(code >= 10 && code <= 83, `code of ${SYMBOLS[i]} is 10..83`);
    assert.equal(code, i + 10, 'table order: a..z, A..Z, 0..9, then punctuation');
  }
});

test('encode refuses unknown characters instead of silently truncating', () => {
  assert.throws(() => encode('hello world'), /not in the symbol table/, 'space is not a link character');
  assert.throws(() => encode('#'), /not in the symbol table/);
  assert.throws(() => decode('1'), /odd number of digits/);
  assert.throws(() => decode('099'), /odd number of digits/);
  assert.throws(() => decode('0909'), /not in the symbol table/, 'code 09 < 10 is invalid');
  assert.throws(() => decode('8484'), /not in the symbol table/, 'code 84 > 83 is invalid');
  assert.throws(() => decode('12ab'), /digit string/);
});

test('the constants pasted into scratch/browser/main.gs match this codec (drift guard)', () => {
  // main.gs's cr_parse compares the first 10 digits of `cr` against these literals, and cq_send
  // writes CLAIM_P + the per-digit encoding below. If the table changes, main.gs must change too.
  assert.equal(CLAIM_PREFIX, '122110182283', 'encode("claim,")');
  assert.equal(LINK_PREFIX, '2118232083', 'encode("link,")');
  assert.equal(encode('mirro'), '2218272724', 'the head of encode("mirror,")');
  assert.equal(BUSY_PREFIX, '1130283483', 'encode("busy,")');
  // cq_send encodes a nonce digit d as the 2-digit code d+62: the digits sit at table index 52..61.
  for (let d = 0; d <= 9; d++) {
    assert.equal(SYMBOLS[52 + d], String(d), 'table order puts 0..9 after a..z, A..Z');
    assert.equal(encode(String(d)), String(d + 62).padStart(2, '0'), `digit ${d} -> code ${d + 62}`);
  }
});

test('nonces are exactly 8 digits, first one 1..9', () => {
  for (const ok of ['12345678', '99999999', '10000000']) assert.equal(isNonce(ok), true, ok);
  for (const bad of ['02345678', '1234567', '123456789', 'abcdefgh', '', '1234 678']) assert.equal(isNonce(bad), false, bad);
});

test('claim request: fixed prefix + encoded nonce, and parse recovers the nonce', () => {
  const value = encodeClaimRequest(NONCE);
  assert.equal(value, CLAIM_PREFIX + encode(NONCE));
  assert.equal(value.length, 14 * 2, '"claim," + 8 nonce digits = 14 symbols');
  assert.match(value, /^\d+$/, 'cloud value is digits only');
  assert.deepEqual(parseClaimRequest(value), { nonce: NONCE });
});

test('claim request parse rejects garbage, other keywords and wrong widths', () => {
  assert.equal(parseClaimRequest(''), null);
  assert.equal(parseClaimRequest('xx'), null);
  assert.equal(parseClaimRequest(LINK_PREFIX + encode(NONCE)), null, 'an answer is not a claim');
  assert.equal(parseClaimRequest(CLAIM_PREFIX + encode('02345678')), null, 'nonce must start 1..9');
  assert.equal(parseClaimRequest(CLAIM_PREFIX + encode('1234567')), null, '7-digit nonce');
  assert.equal(parseClaimRequest(CLAIM_PREFIX + encode('12345678') + encode('x')), null, 'trailing data');
  assert.equal(parseClaimRequest('9'.repeat(60)), null);
});

test('the busy answer comes in two shapes: legacy 26 digits, or 32 with the slot counts', () => {
  // Legacy (an older server without counts): keyword + nonce, nothing else.
  const legacy = encodeBusyAnswer(NONCE);
  assert.equal(legacy.length, 26);
  assert.equal(legacy, BUSY_PREFIX + encode(NONCE));
  assert.deepEqual(parseAnswer(legacy), { kind: 'busy', nonce: NONCE, free: null, capacity: null });
  // With counts (encodeBusyAnswer from the /bridge/mint busy reply): "busy,nonce,f,c," -- the SAME
  // framing as a link answer (three 1-digit fields, comma-validated). 0/2 free is the real shape.
  const counted = encodeBusyAnswer(NONCE, 0, 2);
  assert.equal(counted.length, 36);
  assert.equal(counted, BUSY_PREFIX + encode(NONCE) + encode(',0,2,'));
  assert.deepEqual(parseAnswer(counted), { kind: 'busy', nonce: NONCE, free: 0, capacity: 2 });
  assert.deepEqual(parseAnswer(encodeBusyAnswer('87654321', 1, 4)), { kind: 'busy', nonce: '87654321', free: 1, capacity: 4 });
  // Counts are clamped to one digit (capacity > 9 loses screen precision, never correctness).
  assert.deepEqual(parseAnswer(encodeBusyAnswer(NONCE, 0, 12)), { kind: 'busy', nonce: NONCE, free: 0, capacity: 9 });
  // No counts at all (null) falls back to the legacy shape, and non-integer counts too.
  assert.equal(encodeBusyAnswer(NONCE, null, null), legacy);
  assert.equal(encodeBusyAnswer(NONCE, 0.5, 2), legacy);
  assert.throws(() => encodeBusyAnswer('02345678', 0, 2), /bad nonce/, 'the nonce rule holds in both shapes');
});

test('a full TurboWarp link fits ONE link chunk under the 256-char cloud cap', () => {
  const values = chunkAnswer('link', NONCE, TW_LINK);
  assert.equal(values.length, 1, `got ${values.length} chunks`);
  for (const v of values) assert.ok(v.length <= MAX_CLOUD_VALUE, `value length ${v.length} <= 256`);
  const parsed = parseAnswer(values[0]);
  assert.equal(parsed.kind, 'link');
  assert.equal(parsed.nonce, NONCE);
  assert.equal(parsed.part, 1);
  assert.equal(parsed.total, 1);
  assert.equal(parsed.payload, TW_LINK);
});

test('mirror answers chunk the same way and stay under the cap', () => {
  const values = chunkAnswer('mirror', NONCE, MIRROR_LINK);
  assert.equal(values.length, 1);
  const parsed = parseAnswer(values[0]);
  assert.equal(parsed.kind, 'mirror');
  assert.equal(parsed.payload, MIRROR_LINK);
  assert.ok(values[0].length <= MAX_CLOUD_VALUE);
});

test('long payloads are split into <= 9 ordered chunks that all parse and reassemble', () => {
  const longLink = 'turbowarp.org/1452639247?cloud_host=' + 'x'.repeat(300);
  const values = chunkAnswer('link', NONCE, longLink);
  assert.ok(values.length >= 2 && values.length <= 9, `chunked into ${values.length}`);
  for (const v of values) assert.ok(v.length <= MAX_CLOUD_VALUE, `chunk length ${v.length} <= 256`);
  const collector = createResponseCollector();
  let result = null;
  values.forEach((v, i) => {
    const parsed = parseAnswer(v);
    assert.ok(parsed, `chunk ${i + 1} parses`);
    assert.equal(parsed.nonce, NONCE);
    assert.equal(parsed.part, i + 1, 'parts are 1-based in write order');
    assert.equal(parsed.total, values.length);
    result = collector.add(parsed);
    if (i < values.length - 1) assert.equal(result, null, 'incomplete until the last part');
  });
  assert.equal(result, longLink, 'reassembled payload is the original link, byte for byte');
});

test('the collector assembles out-of-order parts and resets cleanly', () => {
  const values = chunkAnswer('mirror', NONCE, 'abcdefghij'.repeat(30));
  const collector = createResponseCollector();
  const parsed = values.map(parseAnswer);
  assert.equal(collector.add(parsed[2]), null);
  assert.equal(collector.count, 1);
  assert.equal(collector.add(parsed[0]), null);
  assert.equal(collector.add(parsed[1]), 'abcdefghij'.repeat(30), 'completes with the last missing part');
  assert.equal(collector.count, 0, 'state is consumed on completion');
  collector.reset();
  assert.equal(collector.add(parsed[0]), null);
});

test('part/total are single digits: more than 9 chunks is refused loudly', () => {
  assert.throws(() => chunkAnswer('link', NONCE, 'a'.repeat(maxPayloadSymbols('link') * 9 + 2)), /9 chunks/);
});

test('payload budget: header + payload never exceeds one cloud value', () => {
  for (const kind of ['link', 'mirror']) {
    const max = maxPayloadSymbols(kind);
    const values = chunkAnswer(kind, NONCE, 'x'.repeat(max));
    assert.equal(values.length, 1);
    assert.equal(values[0].length, MAX_CLOUD_VALUE, `${kind} at max payload exactly fills 256 chars`);
  }
});

test('parseAnswer rejects malformed answers: bad keyword, bad nonce, missing commas, odd digits', () => {
  assert.equal(parseAnswer(''), null);
  assert.equal(parseAnswer('abc'), null);
  assert.equal(parseAnswer('9'.repeat(26)), null, 'digits, but decodes to symbols outside the table');
  assert.equal(parseAnswer(encode('bogus,') + encode(NONCE).padEnd(26, '0')), null, 'unknown keyword');
  assert.equal(parseAnswer(encode('link,') + encode('02345678') + encode(',1,1,')), null, 'nonce must start 1..9');
  assert.equal(parseAnswer(encode('link,') + encode('12345678') + encode('1,1,')), null, 'missing leading comma of ",p,t,"');
  assert.equal(parseAnswer(encode('busy,') + encode('12345678') + encode('x')), null, 'busy legacy has no payload');
  assert.equal(parseAnswer(encode('busy,') + encode('12345678') + encode(',1,')), null, 'busy counts need BOTH digits and the trailing comma');
  assert.equal(parseAnswer(encode('busy,') + encode('12345678') + encode(',1,') + '00'), null, 'an out-of-table count field rejects the whole value');
  assert.equal(parseAnswer(encode('link,') + encode('12345678') + encode(',0,1,') + encode('a')), null, 'part 0');
  assert.equal(parseAnswer(encode('link,') + encode('12345678') + encode(',2,1,') + encode('a')), null, 'part > total');
});

test('the docs example handshake round-trips end to end: claim -> link + mirror -> decode', () => {
  // Exactly what the bridge writes after one claim, and what the project must end up showing.
  const claim = encodeClaimRequest(NONCE);
  const parsedClaim = parseClaimRequest(claim);
  assert.deepEqual(parsedClaim, { nonce: NONCE });
  const token = 'AbCdEfGhIjKlMnOpQrStUv';
  const tw = chunkAnswer('link', parsedClaim.nonce, `${TW_LINK.slice(0, -token.length)}${token}`);
  const mirror = chunkAnswer('mirror', parsedClaim.nonce, MIRROR_LINK);
  const busy = [encodeBusyAnswer(parsedClaim.nonce, 0, 2)];
  for (const v of [...tw, ...mirror, ...busy]) {
    assert.match(v, /^\d+$/, 'every value is cloud-safe digits');
    assert.ok(v.length <= 256);
  }
  const collector = createResponseCollector();
  const answers = [...tw, ...mirror].map(parseAnswer).map((a) => collector.add(a)).filter(Boolean);
  assert.deepEqual(answers, [TW_LINK, MIRROR_LINK], 'the project puts exactly these two links into copy_link');
  assert.deepEqual(parseAnswer(busy[0]), { kind: 'busy', nonce: NONCE, free: 0, capacity: 2 });
});
