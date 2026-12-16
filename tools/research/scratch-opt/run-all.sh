#!/bin/bash
# The sequence behind docs/scratch-optimization.md (about 40 min on a loaded 4-core box). Output goes to results/.
# usage: ./run-all.sh [bench]    ("bench" skips page capture and the micro/hat/pixel tests)
export PATH=$HOME/.local/opt/node/bin:$HOME/.local/opt/goboscript:$PATH LD_LIBRARY_PATH=$HOME/.local/opt/chromium-libs/usr/lib/x86_64-linux-gnu
cd "$(dirname "$0")"; mkdir -p results; T=/tmp/research-scratch-opt
if [ "$1" != bench ]; then node capture-pages.mjs $T/pages; fi
node gen.mjs stub $T/proj-stub $T/stub.sb3 && node gen.mjs vm $T/proj-vm $T/vm.sb3 && node gen.mjs pen $T/proj-pen $T/pen.sb3
node make-variant.mjs $T/prod-base.sb3 base; node make-variant.mjs $T/prod-fast.sb3 fast
node formats.mjs $T/pages > results/format-sizes.txt
for s in hn wiki hn-scroll100; do node run.mjs $T/stub.sb3 $T/proj-stub/variants.json --scene $s --rounds 15 --reps 3 --out results/stub-$s.json > results/stub-$s.txt 2>&1; done
node run.mjs $T/vm.sb3 $T/proj-vm/variants.json --scene hn --rounds 15 --reps 3 --out results/vm-hn.json > results/vm-hn.txt 2>&1
node run.mjs $T/pen.sb3 $T/proj-pen/variants.json --scene hn --rounds 15 --reps 2 --nogldraw --out results/pen-nogl-hn.json > results/pen-nogl-hn.txt 2>&1
node run.mjs $T/stub.sb3 $T/proj-stub/variants.json --scene hn --rounds 15 --reps 3 --query '?stuck' --out results/stub-hn-stuck.json > results/stub-hn-stuck.txt 2>&1
node ab-real.mjs $T/prod-base.sb3 $T/prod-fast.sb3 --rounds 8 --frames 8 > results/ab-real-nogl.txt 2>&1
if [ "$1" != bench ]; then
  node gen-micro.mjs $T/proj-micro $T/micro.sb3
  for n in 0 100 400; do node gen-micro.mjs $T/proj-hats$n $T/hats$n.sb3 $n; done
  node run-micro.mjs $T/micro.sb3 $T/proj-micro/names.json --rounds 7 --out results/micro.json > results/micro.txt 2>&1
  node run-hats.mjs 5 > results/hats.txt 2>&1
  node verify-pixels.mjs $T/prod-base.sb3 $T/prod-fast.sb3 > results/verify-pixels.txt 2>&1
fi
echo ALLDONE > results/ALLDONE
