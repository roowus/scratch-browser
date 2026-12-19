# Cross-validation: the Python codec (bridge_codec.py) vs the Node codec
# (server/src/scratch-bridge-codec.js, THE spec). Sends a corpus through the real Node codec via
# node_codec_driver.mjs and requires byte-for-byte agreement on encode/decode, claim parsing,
# busy answers, chunking and answer parsing -- including on garbage that both must reject.
#
# Run:  cd /home/lewis/bridge-py && python3 test_codec_fuzz.py
#       (needs `node`; REPO env, default the sibling manta-2 checkout)

import json
import os
import random
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bridge_codec as py  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.environ.get("REPO")
if not REPO:
    # default: walk up from this file to the repo root (tools/bridge-py -> repo root)
    d = HERE
    for _ in range(5):
        if os.path.exists(os.path.join(d, "server", "src", "scratch-bridge-codec.js")):
            REPO = d
            break
        d = os.path.dirname(d)
    REPO = REPO or os.path.join(HERE, "..", "manta-2")
NODE_DRIVER = os.path.join(HERE, "node_codec_driver.mjs")

rng = random.Random(20261218)

# ---------------------------------------------------------------- corpus
fixed = [
    "", "a", "claim,", "link,", "mirror,", "busy,",
    "claim,12345678", "link,12345678,1,3,",
    "https://scratch-browser.roow.us/play/AbCdEf-123_~xyz",
    ("turbowarp.org/1452639247?cloud_host=wss://tok.scratch-browser.roow.us"
     "&extension=https://scratch-browser.roow.us/ext.js"),
    py.SYMBOLS,               # every symbol once, forward
    py.SYMBOLS[::-1],         # and backward
    py.SYMBOLS * 3,
    "00000000",
]
for _ in range(400):  # random strings over the full symbol table
    fixed.append("".join(rng.choice(py.SYMBOLS) for _ in range(rng.randint(0, 400))))
for _ in range(200):  # random digit strings (decode targets), valid and invalid
    fixed.append("".join(rng.choice("0123456789") for _ in range(rng.choice([1, 2, 3, 15, 16, 27, 35, 40, 41, 99, 256, 257]))))
corpus = fixed

claims = [str(rng.randint(10_000_000, 99_999_999)) for _ in range(300)]
busy_args = [[n, rng.randint(0, 12), rng.randint(0, 12)] for n in claims]
chunk_args = []
for n in claims:
    for kind in ("link", "mirror"):
        payload = "".join(rng.choice(py.SYMBOLS) for _ in range(rng.randint(0, 250)))
        chunk_args.append([kind, n, payload])

# garbage cq/cr values: both implementations must reject identically
garbage = ["", "1", "12", "9999", "0" * 28,
           py.encode("claim,") + "00000000",        # nonce below range -> rejected
           py.encode("claim,") + "1234567890",      # 10 digits -> length mismatch
           "1234567890123456789012345678", "9999999999",
           py.encode("nope,") + "12345678,1,1,",
           py.encode("link,12345678,9,9,") + "aa",  # part > total-ish nonsense, out-of-table codes
           "1199",                                   # out-of-table code 99
           py.encode("busy,12345678") + "5",        # 28-digit busy -> invalid length
           py.encode("busy,12345678,1,2") + "0",    # 36 digits but missing trailing comma slot
           ]

request = {"roundtrip": corpus, "claims": claims, "busy": busy_args, "chunks": chunk_args, "garbage": garbage}
driver = subprocess.run(["node", NODE_DRIVER], input=json.dumps(request),
                        capture_output=True, text=True, timeout=60,
                        env={**os.environ, "REPO": REPO})
if driver.returncode != 0:
    print(driver.stderr)
    sys.exit("node codec driver failed")
node = json.loads(driver.stdout)

fails = 0

def check(label, a, b):
    global fails
    if a != b:
        fails += 1
        print(f"MISMATCH {label}:\n  py   = {a!r}\n  node = {b!r}")

# ---------------------------------------------------------------- agreement
for s, res in zip(corpus, node["roundtrip"]):
    if res["enc"]["ok"]:
        py_out = py.encode(s)
        check(f"encode({s[:40]!r})", py_out, res["enc"]["out"])
        check(f"decode-roundtrip({s[:40]!r})", py.decode(py_out), s)
        check(f"node-roundtrip({s[:40]!r})", res["dec"], s)
    else:
        try:
            py.encode(s)
            fails += 1
            print(f"MISMATCH encode-reject: node rejected {s[:40]!r}, python accepted")
        except ValueError:
            pass

check("SYMBOLS", py.SYMBOLS, node["symbols"])
check("CLAIM_PREFIX", py.CLAIM_PREFIX, node["claimPrefix"])
check("LINK_PREFIX", py.LINK_PREFIX, node["linkPrefix"])
check("MIRROR_PREFIX", py.MIRROR_PREFIX, node["mirrorPrefix"])
check("BUSY_PREFIX", py.BUSY_PREFIX, node["busyPrefix"])
check("maxPayload link", py.max_payload_symbols("link"), node["maxPayloadLink"])
check("maxPayload mirror", py.max_payload_symbols("mirror"), node["maxPayloadMirror"])

for nonce, enc in zip(claims, node["claims"]):
    py_enc = py.encode_claim_request(nonce)
    check(f"encodeClaimRequest({nonce})", py_enc, enc)
for nonce, parsed in zip(claims, node["parseClaimsValid"]):
    check(f"parseClaimRequest({nonce})", py.parse_claim_request(py.encode_claim_request(nonce)), parsed)

for [n, f, c], enc, legacy in zip(busy_args, node["busy"], node["busyLegacy"]):
    py_busy = py.encode_busy_answer(n, f, c)
    check(f"encodeBusyAnswer({n},{f},{c})", py_busy, enc)
    check(f"encodeBusyAnswer-legacy({n})", py.encode_busy_answer(n), legacy)
    check(f"parseAnswer busy({n})", py.parse_answer(py_busy),
          node["parseAnswers"][len(garbage) + busy_args.index([n, f, c])])

for [k, n, p], enc in zip(chunk_args, node["chunked"]):
    py_parts = py.chunk_answer(k, n, p)
    check(f"chunkAnswer({k},{n},len={len(p)})", py_parts, enc)
    if py_parts:
        # node's parseAnswers holds ONE entry PER PART: skip every prior entry's parts
        idx = len(garbage) + len(busy_args) + sum(
            max(1, len(py.chunk_answer(kk, nn, pp))) for [kk, nn, pp] in chunk_args[:chunk_args.index([k, n, p])])
        check(f"parseAnswer {k}({n}) last part", py.parse_answer(py_parts[-1]), node["parseAnswers"][idx + len(py_parts) - 1])

for g, pc, pa in zip(garbage, node["parseClaims"], node["parseAnswers"]):
    check(f"parseClaimRequest({g[:30]!r})", py.parse_claim_request(g), pc)
    check(f"parseAnswer({g[:30]!r})", py.parse_answer(g), pa)

# ---------------------------------------------------------------- verdict
total = (len(corpus) * 3 + 7 + len(claims) * 2 + len(busy_args) * 3
         + len(chunk_args) * 2 + len(garbage) * 2)
if fails:
    print(f"FAIL: {fails} mismatch(es) out of ~{total} comparisons")
    sys.exit(1)
print(f"OK: Python codec matches the Node codec on ~{total} comparisons "
      f"(corpus of {len(corpus)} strings, {len(claims)} randomized nonces, "
      f"{len(chunk_args)} chunked answers, {len(garbage)} garbage values)")
