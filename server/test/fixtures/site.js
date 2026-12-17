// Tiny local http server used by session.test.js. Records which paths were requested.
import http from 'node:http';

const PAGES = {
  '/': `<!doctype html><title>Home Page</title>
<body style="margin:0;background:#ff0000">
<a id="go" href="/long" style="position:absolute;left:10px;top:10px;width:200px;height:50px;display:block;background:#0000ff;color:#fff">long</a>
<a id="popup" href="/long" target="_blank" style="position:absolute;left:10px;top:80px;width:200px;height:50px;display:block;background:#00ff00">popup</a>
<a id="winopen" href="#" onclick="window.open('/form');return false" style="position:absolute;left:10px;top:150px;width:200px;height:50px;display:block;background:#ffff00">winopen</a>
<a id="dl" href="/download" style="position:absolute;left:10px;top:220px;width:200px;height:50px;display:block;background:#00ffff">download</a>
</body>`,
  '/storm': `<!doctype html><title>Storm</title>
<body style="margin:0"><div style="position:absolute;left:0;top:0;width:300px;height:300px;background:#ff00ff"
 onclick="for(let i=0;i<6;i++)window.open('/form?n='+i)"></div>
<div style="position:absolute;left:310px;top:0;width:80px;height:100px;background:#00ffff"
 onclick="window.open('/long?second')"></div></body>`,
  // opens a popup from a timer, without any user input
  '/auto-popup': `<!doctype html><title>Auto</title><body onload="setTimeout(()=>window.open('/form?auto'),100)">x</body>`,
  '/long': `<!doctype html><title>Long Page</title>
<body style="margin:0"><div style="height:6000px;background:linear-gradient(#ffffff,#000000)">tall</div></body>`,
  '/form': `<!doctype html><title>Form</title>
<body style="margin:0"><input id="box" autofocus style="position:absolute;left:10px;top:10px;width:300px;height:30px"
 oninput="document.title='typed:'+this.value"></body>`,
  // "browser game" input fixture: shows the keys currently HELD (keydown adds, keyup removes), what a game loop would read
  '/keys': `<!doctype html><title>Keys</title>
<body style="margin:0"><pre id="held" style="font:20px monospace;position:absolute;left:10px;top:10px"></pre>
<pre id="log" style="font:12px monospace;position:absolute;left:10px;top:60px"></pre>
<script>
const held = new Set();
const show = () => { document.getElementById('held').textContent = 'held:' + [...held].sort().join(','); };
addEventListener('keydown', (e) => { held.add(e.key); show();
  document.getElementById('log').textContent += 'D' + e.key + ' '; });
addEventListener('keyup', (e) => { held.delete(e.key); show();
  document.getElementById('log').textContent += 'U' + e.key + ' '; });
show();
</script>`,
  '/alert': `<!doctype html><title>Alert</title><body onload="alert('hi');document.title='after alert'">x</body>`,
  '/with-img': (ctx) => `<!doctype html><title>Img</title><body><img src="http://${ctx.hostHeader.replace(/^allowed\.test/, '127.0.0.1')}/secret-img"></body>`,
};

export async function startFixture() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    hits.push(url.pathname);
    const ctx = { hostHeader: req.headers.host ?? '' };
    if (url.pathname === '/redirect-to-secret') {
      res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/secret` });
      return res.end();
    }
    if (url.pathname === '/redirect-ok') {
      res.writeHead(302, { location: '/long' });
      return res.end();
    }
    if (url.pathname === '/hang') return; // never answers
    if (url.pathname === '/slow') {
      return setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<title>Slow</title>slow');
      }, 600);
    }
    if (url.pathname === '/download') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=x.bin' });
      return res.end('binary');
    }
    const page = PAGES[url.pathname];
    if (page) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(typeof page === 'function' ? page(ctx) : page);
    }
    res.writeHead(url.pathname === '/secret' || url.pathname === '/secret-img' ? 200 : 404, { 'content-type': 'text/html' });
    res.end('<title>Secret</title>secret');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port,
    hits,
    base: `http://127.0.0.1:${port}`,
    count: (path) => hits.filter((h) => h === path).length,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
}
