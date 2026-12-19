import sharp from 'sharp';
async function load(p) { const { data, info } = await sharp(p).removeAlpha().raw().toBuffer({ resolveWithObject: true }); return { data, W: info.width, H: info.height }; }
for (const tag of ['full-settle600', 'full-settle0', 'small-settle600', 'small-settle0']) {
  const a = await load(`/tmp/probe-small/burnin/${tag}-fresh.png`);
  const b = await load(`/tmp/probe-small/burnin/${tag}-after.png`);
  const W = a.W, H = a.H;
  const cnt = { '0,0': 0, '0,1': 0, '1,0': 0, '1,1': 0, total: 0 };
  const byRow = new Array(H).fill(0);
  let maxd = 0, sum = 0, n = 0;
  for (let y = 48; y < H; y++) for (let x = 0; x < W; x++) {
    const p = (y * W + x) * 3;
    let m = 0;
    for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs(a.data[p+c] - b.data[p+c]));
    sum += m; n++;
    if (m > 8) { cnt.total++; byRow[y]++; cnt[`${x%2},${y%2}`]++; if (m > maxd) maxd = m; }
  }
  console.log(tag, 'bad>8:', cnt.total, 'maxdelta:', maxd, 'meanmaxdelta:', (sum/n).toFixed(4), 'parity (x%2,y%2):', JSON.stringify(cnt));
  const nz = byRow.map((v, y) => [y, v]).filter(([, v]) => v > 0);
  console.log('  rows with bad px:', JSON.stringify(nz.slice(0, 12)), '... total rows:', nz.length);
}
