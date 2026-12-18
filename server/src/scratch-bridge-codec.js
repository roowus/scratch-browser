// Numeric codec for the Scratch-cloud claim bridge (docs/scratch-bridge.md).
//
// Scratch's own cloud variables only carry digit-only strings (digits, '-', '.'; <= 256 chars;
// letters are stripped), so the whole handshake travels ENCODED: every symbol of a message
// becomes a 2-digit decimal code (10..83, zero-padded). The project decodes pairs back into
// characters with a 74-entry symbol list -- the same positional digit-pair style the frame
// payload already uses (docs/protocol.md).
//
// Messages (one per cloud-variable write):
//   project -> bridge (cloud var `cq`):  encode("claim," + nonce)                  (28 digits)
//   bridge -> project (cloud var `cr`):  encode("busy," + nonce)                   (26 digits, legacy)
//                                        encode("busy," + nonce + ",f,c,")         (36 digits, with counts)
//                                        encode("link,"   + nonce + ",p,t,") + payload
//                                        encode("mirror," + nonce + ",p,t,") + payload
// where p/t are 1-digit part/total numbers and payload is the encoded link split into chunks
// that each fit one 256-char cloud value. The links themselves are encoded with the same table
// (2 digits per character), so a full TurboWarp link (~103 symbols) travels as ~206 digits in
// ONE chunk under the cap. The busy answer's f/c carry the slot counts the server knows when it
// refused the mint (free/capacity, 1 digit each, clamped to 9): the claim screen says
// "0/2 sessions free - try again in ~30 s" instead of a bare "all busy". Both busy shapes stay
// valid forever (the 26-digit one has no counts; the project falls back to the old wording).
//
// The Scratch side parses these positionally: a fixed-size keyword ("link,"/"busy," = 5 symbols,
// "mirror," = 7), then the 8-digit nonce, then part/total/payload at fixed offsets. That is why
// the keyword lengths are load-bearing and why the nonce is always exactly 8 digit characters.

/** Every symbol that may appear in a claim message or in a link. Index i has code 10 + i. */
export const SYMBOLS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789./?:=&-%_+~,';
/** One cloud-variable value holds at most this many characters on scratch.mit.edu. */
export const MAX_CLOUD_VALUE = 256;

const CODE_OF = new Map([...SYMBOLS].map((ch, i) => [ch, i + 10]));
const CHAR_OF = new Map([...SYMBOLS].map((ch, i) => [i + 10, ch]));

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Encode a message into Scratch-cloud-safe digits. The table includes UPPERCASE on purpose:
 * claim tokens are base64url (case-sensitive -- lowercasing one would mint a DIFFERENT token)
 * and encodeURIComponent escapes use uppercase hex (%3A). Throws on any character outside the
 * table so a bad link cannot turn into a truncated claim.
 */
export function encode(text) {
  if (typeof text !== 'string') throw new TypeError('encode wants a string');
  let out = '';
  for (const ch of text) {
    const code = CODE_OF.get(ch);
    if (code === undefined) throw new Error(`codec: character ${JSON.stringify(ch)} is not in the symbol table`);
    out += pad2(code);
  }
  return out;
}

/** Decode a digits-only message back into text. Throws on odd length or an out-of-table code. */
export function decode(digits) {
  if (typeof digits !== 'string' || !/^\d*$/.test(digits)) throw new Error('codec: value is not a digit string');
  if (digits.length % 2 !== 0) throw new Error('codec: odd number of digits (every symbol is 2 digits)');
  let out = '';
  for (let i = 0; i < digits.length; i += 2) {
    const code = Number(digits.slice(i, i + 2));
    const ch = CHAR_OF.get(code);
    if (ch === undefined) throw new Error(`codec: code ${code} is not in the symbol table`);
    out += ch;
  }
  return out;
}

/** An 8-digit nonce ("10000000".."99999999") -- the concurrency key of the whole handshake. */
export function isNonce(nonce) {
  return typeof nonce === 'string' && /^[1-9][0-9]{7}$/.test(nonce);
}

// --- fixed message shapes (positionally parsed by the project; keep the widths in sync) -------

/** Digit prefix of the project -> bridge claim request ("claim," encoded). */
export const CLAIM_PREFIX = encode('claim,');

/** Digit prefixes of the three bridge -> project answers. */
export const LINK_PREFIX = encode('link,');
export const MIRROR_PREFIX = encode('mirror,');
export const BUSY_PREFIX = encode('busy,');

/** Symbols before the payload of each answer ("<keyword>," + nonce + ",p,t,"). */
const HEADER_SYMBOLS = { link: encode('link,').length / 2 + 8 + 5, mirror: encode('mirror,').length / 2 + 8 + 5 };

/** How many payload symbols fit in one cloud value for each answer kind. */
export function maxPayloadSymbols(kind) {
  const header = HEADER_SYMBOLS[kind];
  if (!header) throw new Error(`codec: unknown kind ${JSON.stringify(kind)}`);
  return Math.floor((MAX_CLOUD_VALUE - header * 2) / 2);
}

/** The claim request the project writes to `cq`: encode("claim," + nonce). */
export function encodeClaimRequest(nonce) {
  if (!isNonce(nonce)) throw new Error(`codec: bad nonce ${JSON.stringify(nonce)}`);
  return CLAIM_PREFIX + encode(nonce);
}

/**
 * Parse a `cq` value the way the project reads a `cr` value: fixed positions, digits only.
 * Returns { nonce } or null for anything that is not a well-formed claim request.
 */
export function parseClaimRequest(value) {
  if (typeof value !== 'string' || !value.startsWith(CLAIM_PREFIX)) return null;
  let nonce;
  try {
    nonce = decode(value.slice(CLAIM_PREFIX.length, CLAIM_PREFIX.length + 16));
  } catch {
    return null;
  }
  if (!isNonce(nonce)) return null;
  if (value.length !== CLAIM_PREFIX.length + 16) return null;
  return { nonce };
}

/**
 * The busy answer for one refused mint. With the slot counts (free/capacity, both small
 * non-negative integers) it is the 36-digit shape `busy,<nonce>,<f>,<c>,` -- the SAME framing the
 * link/mirror answers use (keyword + nonce + three 1-digit fields + comma), so the project's
 * positional parser handles it with the machinery it already has. Without counts (an older server
 * on the other end of /bridge/mint) it falls back to the legacy 26-digit `busy,<nonce>`, which
 * every project version parses. Counts are clamped to one digit (capacity > 9 deployments lose
 * precision on the screen, never correctness).
 */
export function encodeBusyAnswer(nonce, free = null, capacity = null) {
  if (!isNonce(nonce)) throw new Error(`codec: bad nonce ${JSON.stringify(nonce)}`);
  const ok = (n) => Number.isInteger(n) && n >= 0;
  if (ok(free) && ok(capacity)) {
    return encode(`busy,${nonce},${Math.min(free, 9)},${Math.min(capacity, 9)},`);
  }
  return encode(`busy,${nonce}`);
}

/**
 * Split a link (the RAW string, not yet encoded) into chunks and build the full `cr` values for
 * one answer. Returns an array of 1..9 cloud-variable values (write them ~1.1 s apart: Scratch
 * paces cloud writes, docs/scratch-bridge.md "Pacing").
 */
export function chunkAnswer(kind, nonce, payload) {
  if (kind !== 'link' && kind !== 'mirror') throw new Error(`codec: cannot chunk ${JSON.stringify(kind)}`);
  if (!isNonce(nonce)) throw new Error(`codec: bad nonce ${JSON.stringify(nonce)}`);
  const max = maxPayloadSymbols(kind);
  if (payload.length > max * 9) throw new Error(`codec: ${kind} payload needs more than 9 chunks`);
  const chunks = [];
  for (let i = 0; i < payload.length; i += max) chunks.push(payload.slice(i, i + max));
  if (chunks.length === 0) chunks.push('');
  const total = chunks.length;
  return chunks.map((chunk, i) => encode(`${kind},${nonce},${i + 1},${total},${chunk}`));
}

/**
 * Parse one `cr` value exactly the way the project does (fixed offsets per keyword, then the
 * remainder is the payload). Returns
 *   { kind: 'busy', nonce, free, capacity }   for the busy answer; free/capacity are 1-digit
 *                                             counts when present (the 36-digit shape), null
 *                                             for the legacy 26-digit one
 *   { kind: 'link'|'mirror', nonce, part, total, payload }   payload as a STRING (decoded)
 * or null for anything malformed. `total` counts chunks of THIS kind, not all answers.
 */
export function parseAnswer(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || value.length < 2) return null;
  try {
    const head = decode(value.slice(0, 10));
    if (head === 'link,' || head === 'busy,') {
      const kind = head === 'link,' ? 'link' : 'busy';
      const nonce = decode(value.slice(10, 26));
      if (!isNonce(nonce)) return null;
      if (kind === 'busy') {
        if (value.length === 26) return { kind, nonce, free: null, capacity: null };
        if (value.length === 36) {
          const header = decode(value.slice(0, 36));
          const m = /^busy,(\d{8}),(\d),(\d),$/.exec(header);
          if (!m || m[1] !== nonce) return null;
          return { kind, nonce, free: Number(m[2]), capacity: Number(m[3]) };
        }
        return null;
      }
      // "link," + nonce + ",p,t," + payload: 18 header symbols = 36 digits
      if (value.length < 36) return null;
      const header = decode(value.slice(0, 36));
      const m = /^link,(\d{8}),(\d),(\d),$/.exec(header);
      if (!m || !isNonce(m[1])) return null;
      const part = Number(m[2]);
      const total = Number(m[3]);
      if (!(part >= 1 && part <= total && total <= 9)) return null;
      const payload = decode(value.slice(36));
      return { kind, nonce, part, total, payload };
    }
    if (head === 'mirro') {
      // "mirror," + nonce + ",p,t," + payload: 20 header symbols = 40 digits
      if (value.length < 40) return null;
      const header = decode(value.slice(0, 40));
      const m = /^mirror,(\d{8}),(\d),(\d),$/.exec(header);
      if (!m || !isNonce(m[1])) return null;
      const part = Number(m[2]);
      const total = Number(m[3]);
      if (!(part >= 1 && part <= total && total <= 9)) return null;
      const payload = decode(value.slice(40));
      return { kind: 'mirror', nonce: m[1], part, total, payload };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Collects the chunked parts of one answer kind until they are complete. Parts arrive one
 * cloud write (~1.1 s) apart; the project keeps them in a list and assembles when the count
 * matches `total`. `reset()` drops everything (a fresh attempt with a new nonce).
 */
export function createResponseCollector() {
  let parts = [];
  return {
    /** Add one parsed part; returns the full decoded payload when complete, else null. */
    add({ part, total, payload }) {
      if (!(part >= 1 && part <= total && total <= 9)) return null;
      parts[part] = payload;
      for (let i = 1; i <= total; i++) {
        if (typeof parts[i] !== 'string') return null;
      }
      const joined = parts.slice(1, total + 1).join('');
      parts = [];
      return joined;
    },
    reset() {
      parts = [];
    },
    /** How many distinct parts are collected so far (for tests/diagnostics). */
    get count() {
      return parts.filter((p) => typeof p === 'string').length;
    },
  };
}
