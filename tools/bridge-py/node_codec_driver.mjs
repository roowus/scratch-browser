// stdin: one JSON object { roundtrip: [strings], claims: [nonces], busy: [[nonce,free,cap]],
// chunks: [[kind,nonce,payload]], garbage: [strings] }.
// stdout: one JSON object of plain data (the Node codec's verdicts for every request).
// Reads the REAL codec from the repo (REPO env, default ../manta-2 relative to this file).
import { createRequire } from 'node:module';
import path from 'node:path';
import { readFileSync } from 'node:fs';

const REPO = process.env.REPO ?? path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'manta-2');
const require = createRequire(import.meta.url);
const codec = require(path.join(REPO, 'server/src/scratch-bridge-codec.js'));
const {
  encode, decode, parseClaimRequest, parseAnswer, encodeClaimRequest, encodeBusyAnswer,
  chunkAnswer, SYMBOLS, CLAIM_PREFIX, LINK_PREFIX, MIRROR_PREFIX, BUSY_PREFIX, maxPayloadSymbols,
} = codec;

const req = JSON.parse(readFileSync(0, 'utf8'));

const encOrNull = (s) => {
  try { return { ok: true, out: encode(s) }; } catch (e) { return { ok: false, msg: String(e?.message ?? e) }; }
};
const decOrNull = (s) => {
  try { return { ok: true, out: decode(s) }; } catch (e) { return { ok: false, msg: String(e?.message ?? e) }; }
};
const parseClaimOrNull = (s) => parseClaimRequest(s); // returns null or {nonce}
const parseAnswerOrNull = (s) => parseAnswer(s);

const roundtrip = req.roundtrip.map((s) => {
  const e = encOrNull(s);
  return { enc: e, dec: e.ok ? decOrNull(e.out).ok ? decOrNull(e.out).out : null : null };
});
const claims = req.claims.map((n) => encodeClaimRequest(n));
const parseClaims = req.garbage.map((g) => parseClaimOrNull(g));
const parseClaimsValid = req.claims.map((n) => parseClaimOrNull(encodeClaimRequest(n)));
const busy = req.busy.map(([n, f, c]) => encodeBusyAnswer(n, f, c));
const busyLegacy = req.busy.map(([n]) => encodeBusyAnswer(n));
const chunked = req.chunks.map(([k, n, p]) => chunkAnswer(k, n, p));
const parseAnswers = req.garbage.concat(req.busy.map(([n, f, c]) => encodeBusyAnswer(n, f, c)),
  req.chunks.flatMap(([k, n, p]) => chunkAnswer(k, n, p))).map((v) => parseAnswerOrNull(v));

process.stdout.write(JSON.stringify({
  roundtrip,
  symbols: SYMBOLS,
  claimPrefix: CLAIM_PREFIX, linkPrefix: LINK_PREFIX, mirrorPrefix: MIRROR_PREFIX, busyPrefix: BUSY_PREFIX,
  maxPayloadLink: maxPayloadSymbols('link'), maxPayloadMirror: maxPayloadSymbols('mirror'),
  claims, parseClaims, parseClaimsValid, busy, busyLegacy, chunked, parseAnswers,
}));
