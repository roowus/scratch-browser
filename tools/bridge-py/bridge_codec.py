# Numeric codec for the Scratch-cloud claim bridge (docs/scratch-bridge.md).
#
# EXACT port of server/src/scratch-bridge-codec.js to Python (the Node file is the spec;
# cross-validated by test_codec_fuzz.py, which runs the same strings through both
# implementations and requires byte-for-byte identical output).
#
# Scratch's own cloud variables only carry digit-only strings (digits, '-', '.'; <= 256 chars;
# letters are stripped), so the whole handshake travels ENCODED: every symbol of a message
# becomes a 2-digit decimal code (10..83, zero-padded). The project decodes pairs back into
# characters with a 74-entry symbol list.
#
# Messages (one per cloud-variable write):
#   project -> bridge (cloud var `cq`):  encode("claim," + nonce)                  (28 digits)
#   bridge -> project (cloud var `cr`):  encode("busy," + nonce)                   (26 digits, legacy)
#                                        encode("busy," + nonce + ",f,c,")         (36 digits, with counts)
#                                        encode("link,"   + nonce + ",p,t,") + payload
#                                        encode("mirror," + nonce + ",p,t,") + payload

import re

# Index i has code 10 + i. Same string as the Node codec's SYMBOLS export, byte for byte.
SYMBOLS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789./?:=&-%_+~,"
# One cloud-variable value holds at most this many characters on scratch.mit.edu.
MAX_CLOUD_VALUE = 256

_CODE_OF = {ch: i + 10 for i, ch in enumerate(SYMBOLS)}
_CHAR_OF = {i + 10: ch for i, ch in enumerate(SYMBOLS)}

_NONCE_RE = re.compile(r"^[1-9][0-9]{7}$")


def encode(text):
    """Encode a message into Scratch-cloud-safe digits. Raises on any character outside the
    table so a bad link cannot turn into a truncated claim (the Node codec throws; so do we)."""
    if not isinstance(text, str):
        raise TypeError("encode wants a string")
    out = []
    for ch in text:  # Python iterates code points, matching the Node `for (const ch of text)`
        code = _CODE_OF.get(ch)
        if code is None:
            raise ValueError(f"codec: character {json_quote(ch)} is not in the symbol table")
        out.append(f"{code:02d}")
    return "".join(out)


def decode(digits):
    """Decode a digits-only message back into text. Raises on odd length or an out-of-table code."""
    if not isinstance(digits, str) or not re.fullmatch(r"\d*", digits):
        raise ValueError("codec: value is not a digit string")
    if len(digits) % 2 != 0:
        raise ValueError("codec: odd number of digits (every symbol is 2 digits)")
    out = []
    for i in range(0, len(digits), 2):
        code = int(digits[i:i + 2])
        ch = _CHAR_OF.get(code)
        if ch is None:
            raise ValueError(f"codec: code {code} is not in the symbol table")
        out.append(ch)
    return "".join(out)


def json_quote(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def is_nonce(nonce):
    """An 8-digit nonce ("10000000".."99999999") -- the concurrency key of the whole handshake."""
    return isinstance(nonce, str) and bool(_NONCE_RE.fullmatch(nonce))


# --- fixed message shapes (positionally parsed by the project; keep the widths in sync) -------

CLAIM_PREFIX = encode("claim,")
LINK_PREFIX = encode("link,")
MIRROR_PREFIX = encode("mirror,")
BUSY_PREFIX = encode("busy,")

_HEADER_SYMBOLS = {
    "link": len(encode("link,")) // 2 + 8 + 5,
    "mirror": len(encode("mirror,")) // 2 + 8 + 5,
}


def max_payload_symbols(kind):
    """How many payload symbols fit in one cloud value for each answer kind."""
    header = _HEADER_SYMBOLS.get(kind)
    if header is None:
        raise ValueError(f"codec: unknown kind {json_quote(kind)}")
    return (MAX_CLOUD_VALUE - header * 2) // 2


def encode_claim_request(nonce):
    """The claim request the project writes to `cq`: encode("claim," + nonce)."""
    if not is_nonce(nonce):
        raise ValueError(f"codec: bad nonce {json_quote(nonce)}")
    return CLAIM_PREFIX + encode(nonce)


def parse_claim_request(value):
    """Parse a `cq` value: fixed positions, digits only. Returns the nonce string or None."""
    if not isinstance(value, str) or not value.startswith(CLAIM_PREFIX):
        return None
    try:
        nonce = decode(value[len(CLAIM_PREFIX):len(CLAIM_PREFIX) + 16])
    except ValueError:
        return None
    if not is_nonce(nonce):
        return None
    if len(value) != len(CLAIM_PREFIX) + 16:
        return None
    return {"nonce": nonce}


def encode_busy_answer(nonce, free=None, capacity=None):
    """The busy answer for one refused mint. With the slot counts (free/capacity, both small
    non-negative integers) it is the 36-digit shape `busy,<nonce>,<f>,<c>,`; without them the
    legacy 26-digit `busy,<nonce>`. Counts are clamped to one digit."""
    if not is_nonce(nonce):
        raise ValueError(f"codec: bad nonce {json_quote(nonce)}")

    def ok(n):
        return isinstance(n, int) and not isinstance(n, bool) and n >= 0

    if ok(free) and ok(capacity):
        return encode(f"busy,{nonce},{min(free, 9)},{min(capacity, 9)},")
    return encode(f"busy,{nonce}")


def chunk_answer(kind, nonce, payload):
    """Split a link (the RAW string, not yet encoded) into chunks and build the full `cr` values
    for one answer. Returns a list of 1..9 cloud-variable values (write them ~1.1 s apart)."""
    if kind not in ("link", "mirror"):
        raise ValueError(f"codec: cannot chunk {json_quote(kind)}")
    if not is_nonce(nonce):
        raise ValueError(f"codec: bad nonce {json_quote(nonce)}")
    max_len = max_payload_symbols(kind)
    if len(payload) > max_len * 9:
        raise ValueError(f"codec: {kind} payload needs more than 9 chunks")
    chunks = [payload[i:i + max_len] for i in range(0, len(payload), max_len)]
    if not chunks:
        chunks = [""]
    total = len(chunks)
    return [encode(f"{kind},{nonce},{i + 1},{total},{chunk}") for i, chunk in enumerate(chunks)]


_BUSY_HEADER_RE = re.compile(r"^busy,(\d{8}),(\d),(\d),$")


def parse_answer(value):
    """Parse one `cr` value exactly the way the project does (fixed offsets per keyword).
    Returns a dict -- {'kind': 'busy', 'nonce', 'free', 'capacity'} for the busy answer (free/
    capacity None for the legacy 26-digit shape), or {'kind': 'link'|'mirror', 'nonce', 'part',
    'total', 'payload'} -- or None for anything malformed. `total` counts chunks of THIS kind."""
    if not isinstance(value, str) or not re.fullmatch(r"\d+", value) or len(value) < 2:
        return None
    try:
        head = decode(value[:10])
        if head in ("link,", "busy,"):
            kind = "link" if head == "link," else "busy"
            nonce = decode(value[10:26])
            if not is_nonce(nonce):
                return None
            if kind == "busy":
                if len(value) == 26:
                    return {"kind": kind, "nonce": nonce, "free": None, "capacity": None}
                if len(value) == 36:
                    header = decode(value[:36])
                    m = _BUSY_HEADER_RE.match(header)
                    if not m or m.group(1) != nonce:
                        return None
                    return {"kind": kind, "nonce": nonce, "free": int(m.group(2)), "capacity": int(m.group(3))}
                return None
            # "link," + nonce + ",p,t," + payload: 18 header symbols = 36 digits
            if len(value) < 36:
                return None
            header = decode(value[:36])
            m = _parse_header(header, "link")
            if not m:
                return None
            n, part, total = m
            if not (1 <= part <= total <= 9):
                return None
            return {"kind": "link", "nonce": n, "part": part, "total": total, "payload": decode(value[36:])}
        if head == "mirro":
            # "mirror," + nonce + ",p,t," + payload: 20 header symbols = 40 digits
            if len(value) < 40:
                return None
            header = decode(value[:40])
            m = _parse_header(header, "mirror")
            if not m:
                return None
            n, part, total = m
            if not (1 <= part <= total <= 9):
                return None
            return {"kind": "mirror", "nonce": n, "part": part, "total": total, "payload": decode(value[40:])}
        return None
    except ValueError:
        return None


_LINK_MIRROR_HEADER_RE = re.compile(r"^(link|mirror),(\d{8}),(\d),(\d),$")


def _parse_header(header, kind):
    m = _LINK_MIRROR_HEADER_RE.match(header)
    if not m or m.group(1) != kind or not is_nonce(m.group(2)):
        return None
    return m.group(2), int(m.group(3)), int(m.group(4))


class ResponseCollector:
    """Collects the chunked parts of one answer kind until they are complete (the port of
    createResponseCollector). Parts arrive one cloud write (~1.1 s) apart."""

    def __init__(self):
        self._parts = []

    def add(self, part, total, payload):
        if not (1 <= part <= total <= 9):
            return None
        while len(self._parts) < total + 1:
            self._parts.append(None)
        self._parts[part] = payload
        if any(p is None for p in self._parts[1:total + 1]):
            return None
        joined = "".join(self._parts[1:total + 1])
        self._parts = []
        return joined

    def reset(self):
        self._parts = []

    @property
    def count(self):
        return sum(1 for p in self._parts if isinstance(p, str))
