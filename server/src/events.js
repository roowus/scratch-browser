// Parsing of the project -> server event list (`☁ ev`). See docs/protocol.md, "Upstream events".
//
//   in    := ""  |  event ( "¦" event )*
//   event := id "," type ( "," arg )*
//
// The project writes a rolling snapshot of its last 8 events every time, and TurboWarp may drop
// intermediate writes, so `parseUpstream` is stateless and `EventDeduper` filters out what was already
// processed. Nothing in here throws on bad input: garbage events are skipped.

export const EVENT_SEPARATOR = '¦'; // U+00A6
/** Longest string argument (url / text / key) we keep; longer ones are truncated. */
export const MAX_STRING_ARG = 4096;
/** Longest `in` value we look at (cloud variables are limited far below this anyway). */
export const MAX_INPUT_LENGTH = 100_000;

const INT = 'int';
const STR = 'str';

/**
 * Per type: argument kinds in order, with ranges for ints. The number of args is the arity; the LAST
 * argument of a type keeps any further commas (so URLs and typed text survive).
 * Ranges: [min, max] ints are clamped into the range (after rounding), non-numbers drop the event.
 * `optional: true` marks TRAILING arguments an older project does not send (they are simply absent from `args`).
 */
export const EVENT_TYPES = {
  h: [
    { name: 'ver', kind: INT, min: 0, max: 255 },
    { name: 'W', kind: INT, min: 1, max: 9999 },
    { name: 'H', kind: INT, min: 1, max: 9999 },
    { name: 'K', kind: INT, min: 1, max: 7, optional: true }, // ring slots the project has (f0..f{K-1}); missing = 1 (old project)
    { name: 'zoom', kind: INT, min: 25, max: 500, optional: true }, // the project's zoom (100 on restart); reconnect restores it
  ],
  a: [{ name: 'seq', kind: INT, min: 0, max: 2 ** 31 - 1 }],
  n: [{ name: 'url', kind: STR }],
  // claim (docs/claiming.md "Claim from within the project"): a BARE `c` (no arguments) asks the server
  // for a fresh personal /play/<token> link over the cloud connection. `c,x,y` stays the LEGACY click
  // (= d then u at once); the session tells the two apart by arity (0 args = claim, 2 = click) and
  // ignores anything in between (an old malformed click).
  c: [
    { name: 'x', kind: INT, min: -9999, max: 9999, optional: true },
    { name: 'y', kind: INT, min: -9999, max: 9999, optional: true },
  ],
  s: [
    { name: 'x', kind: INT, min: -9999, max: 9999 },
    { name: 'y', kind: INT, min: -9999, max: 9999 },
    { name: 'dy', kind: INT, min: -100000, max: 100000 },
  ],
  // mouse move over the page area (scene px); lets the page react to hover (menus, tooltips, highlighted buttons)
  m: [
    { name: 'x', kind: INT, min: -9999, max: 9999 },
    { name: 'y', kind: INT, min: -9999, max: 9999 },
  ],
  // mouse button down / up at a page position (scene px). With `m` moves in between these make drags work: text selection,
  // sliders, scrollbars, drag and drop, canvas games. A plain click is just d then u at the same spot.
  d: [
    { name: 'x', kind: INT, min: -9999, max: 9999 },
    { name: 'y', kind: INT, min: -9999, max: 9999 },
  ],
  u: [
    { name: 'x', kind: INT, min: -9999, max: 9999 },
    { name: 'y', kind: INT, min: -9999, max: 9999 },
  ],
  // page zoom in percent (Chrome presets 25..500); the server snaps to the view model's limits
  z: [{ name: 'percent', kind: INT, min: 25, max: 500 }],
  // video mode (v1.4): the user picked a lossy capture tier. 0 = normal, 1 = video (JPEG + posterise, same scene size),
  // 2 = video-low (half-res + posterise; the project also sends `x` for the smaller scene). See docs/video-mode.md.
  v: [{ name: 'mode', kind: INT, min: 0, max: 2 }],
  // quality settings (v1.5): the user's VIDEO QUALITY from the settings menu. `colours` = the flat posterise palette
  // size (8..256, mapped to per-channel levels by server/src/qm.js levelsForCount), `jpegQ` = the JPEG capture quality
  // (30..95). Both are clamped into range here, never dropped. jpegQ is optional (an old menu omits it = keep).
  q: [
    { name: 'colours', kind: INT, min: 8, max: 256 },
    { name: 'jpegQ', kind: INT, min: 30, max: 95, optional: true },
  ],
  k: [{ name: 'key', kind: STR }],
  // key down / key up (v1.3, games): hold a key instead of a press flash. Same key vocabulary as `k`.
  // The server dedupes (kd while already down is a no-op, ku only for a held key) and releases every
  // held key on resize, navigation and close, so a lost ku cannot stick.
  kd: [{ name: 'key', kind: STR }],
  ku: [{ name: 'key', kind: STR }],
  t: [{ name: 'text', kind: STR }],
  b: [],
  f: [],
  r: [],
  x: [
    { name: 'W', kind: INT, min: 1, max: 9999 },
    { name: 'H', kind: INT, min: 1, max: 9999 },
    { name: 'last', kind: INT, min: 0, max: 2 ** 31 - 1, optional: true }, // seq the project has consumed so far (lets the server tell a resync from an echo)
  ],
};

const MAX_ID = Number.MAX_SAFE_INTEGER;
// Plain decimal numbers as Scratch prints them (also "12.0", "-3", "1e+21"); rejects "", "0x10", "Infinity", "1 2".
const NUMBER_RE = /^\s*[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?\s*$/i;
const ID_RE = /^\s*\d{1,16}\s*$/;

function parseInt_(raw, spec) {
  if (!NUMBER_RE.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  return Math.min(spec.max, Math.max(spec.min, r));
}

/** Parse a single event string (no separators). Returns {id,type,args} or null. */
export function parseEvent(text) {
  if (typeof text !== 'string') return null;
  const c1 = text.indexOf(',');
  if (c1 < 0) return null;
  const idRaw = text.slice(0, c1);
  if (!ID_RE.test(idRaw)) return null;
  const id = Number(idRaw);
  if (!Number.isSafeInteger(id) || id < 1 || id > MAX_ID) return null;

  const rest = text.slice(c1 + 1);
  const c2 = rest.indexOf(',');
  const type = c2 < 0 ? rest : rest.slice(0, c2);
  const spec = Object.hasOwn(EVENT_TYPES, type) ? EVENT_TYPES[type] : null;
  if (!spec) return null; // unknown type (the caller may log it); also covers empty type
  let tail = c2 < 0 ? null : rest.slice(c2 + 1);

  const args = [];
  for (let i = 0; i < spec.length; i++) {
    if (tail === null) {
      if (spec[i].optional) break; // an older project does not send the trailing optional arguments
      return null; // too few args
    }
    let raw;
    if (i === spec.length - 1) {
      raw = tail; // the last argument keeps its commas
      tail = null;
    } else {
      const c = tail.indexOf(',');
      if (c < 0) {
        if (!spec[i + 1].optional) return null;
        raw = tail;
        tail = null;
      } else {
        raw = tail.slice(0, c);
        tail = tail.slice(c + 1);
      }
    }
    if (spec[i].kind === INT) {
      const v = parseInt_(raw, spec[i]);
      if (v === null) return null;
      args.push(v);
    } else {
      args.push(raw.length > MAX_STRING_ARG ? raw.slice(0, MAX_STRING_ARG) : raw);
    }
  }
  // For arity 0, anything after the type is ignored.
  return { id, type, args };
}

/**
 * Parse the whole `☁ ev` value. Never throws. Events are returned in the order they appear
 * (the project writes oldest first); invalid or unknown ones are skipped.
 * @returns {{events: {id:number,type:string,args:(number|string)[]}[]}}
 */
export function parseUpstream(value) {
  const events = [];
  if (value === null || value === undefined) return { events };
  let s;
  try {
    s = String(value);
  } catch {
    return { events };
  }
  if (s.length > MAX_INPUT_LENGTH) s = s.slice(0, MAX_INPUT_LENGTH);
  if (s === '') return { events };
  for (const part of s.split(EVENT_SEPARATOR)) {
    const ev = parseEvent(part);
    if (ev) events.push(ev);
  }
  return { events };
}

/**
 * Remembers the highest event id processed and only lets newer events through, in id order.
 * One instance per session.
 */
export class EventDeduper {
  #highest = 0;

  get highest() {
    return this.#highest;
  }

  /** Forget everything (e.g. if the project restarted and counts ids from 1 again). */
  reset() {
    this.#highest = 0;
  }

  /**
   * @param {{id:number}[] | {events:{id:number}[]}} parsed output of parseUpstream (or its events array)
   * @returns the new events, sorted by id, each id at most once
   */
  filter(parsed) {
    const list = Array.isArray(parsed) ? parsed : (parsed?.events ?? []);
    const fresh = [];
    const seen = new Set();
    for (const ev of list) {
      if (ev.id <= this.#highest || seen.has(ev.id)) continue;
      seen.add(ev.id);
      fresh.push(ev);
    }
    fresh.sort((a, b) => a.id - b.id);
    if (fresh.length) this.#highest = fresh[fresh.length - 1].id;
    return fresh;
  }

  /** Convenience: parse a raw `☁ ev` value and filter it. */
  push(value) {
    return this.filter(parseUpstream(value));
  }
}
