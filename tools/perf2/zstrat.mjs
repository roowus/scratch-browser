// Which zlib knobs matter for pixel-frame messages? One full frame per page (from frames.mjs), median of 7 runs. usage: node tools/perf2/zstrat.mjs
import zlib from 'node:zlib';
import { captureFrames } from './frames.mjs';
import { median } from './lib.mjs';
const frames = await captureFrames();
const C = zlib.constants;
const hr = () => Number(process.hrtime.bigint()) / 1e6;
const variants = {};
for (const level of [1, 2, 3, 4, 6]) for (const windowBits of [9, 10, 11, 12, 13, 15]) variants[`L${level} windowBits ${windowBits}`] = { level, windowBits };
variants['L1 huffman-only'] = { level: 1, strategy: C.Z_HUFFMAN_ONLY };
console.log('| zlib setting | HN full: KB (x) / ms | Wikipedia full | fixture full |\n|---|---|---|---|');
for (const [name, o] of Object.entries(variants)) {
  const cells = [];
  for (const page of ['hackernews', 'wikipedia', 'fixture']) {
    const b = Buffer.from(frames[page][0].text);
    const ts = [];
    let n = 0;
    for (let i = 0; i < 7; i++) { const t = hr(); n = zlib.deflateRawSync(b, { ...o, finishFlush: C.Z_SYNC_FLUSH }).length; ts.push(hr() - t); }
    cells.push(`${(n / 1024).toFixed(0)} (${(b.length / n).toFixed(2)}x) / ${median(ts).toFixed(1)} ms`);
  }
  console.log(`| ${name} | ${cells.join(' | ')} |`);
}
process.exit(0);
