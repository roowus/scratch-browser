// Node 'ws' control client: the EXACT client stack the production bridge uses, writing the same
// kind of value to the same throwaway projects the Python test wrote to. Same session cookie,
// same machine/IP. If Node lands where Python does not, the stack matters; if neither lands,
// the drop is not client-stack-level for these targets.
//
// Usage: node phase2_node_control.mjs <project-id> <session-file>
// Needs the repo's node_modules for `ws` (or npm i ws here).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [pid, sessionFile] = process.argv.slice(2);
const sid = fs.readFileSync(sessionFile, 'utf8').trim().replace(/^"|"$/g, '');

// import ws from the repo checkout if not installed here
let WebSocket;
try {
  WebSocket = (await import('ws')).WebSocket;
} catch {
  WebSocket = (await import(
    path.resolve('/home/lewis/orca/workspaces/scratch-browser/manta-2/server/node_modules/ws/index.js')
  )).WebSocket;
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36 scratch-browser-bridge';
const value = '33' + String(Date.now() % 10000000).padStart(8, '0');

const ws = new WebSocket('wss://clouddata.scratch.mit.edu', {
  headers: { Origin: 'https://scratch.mit.edu', 'User-Agent': UA, Cookie: `scratchsessionsid=${sid};` },
});
const t0 = Date.now();
ws.on('open', () => {
  console.log(`[${Date.now() - t0}ms] open`);
  ws.send(JSON.stringify({ method: 'handshake', user: 'BigBoyStudios798', project_id: String(pid) }) + '\n');
  setTimeout(() => {
    ws.send(JSON.stringify({ method: 'set', user: 'BigBoyStudios798', project_id: String(pid), name: '☁ pytest', value }) + '\n');
    console.log(`[${Date.now() - t0}ms] sent set ☁ pytest = ${value}`);
  }, 1000);
});
ws.on('message', (d) => console.log(`[${Date.now() - t0}ms] recv:`, d.toString().slice(0, 120)));
ws.on('close', (code, reason) => console.log(`[${Date.now() - t0}ms] close ${code} ${reason}`));
ws.on('error', (e) => console.log('error:', e.message));

setTimeout(async () => {
  ws.close();
  const res = await fetch(`https://clouddata.scratch.mit.edu/logs?projectid=${pid}&limit=10&offset=0`);
  const events = await res.json();
  console.log('log:', events.map((e) => [e.name, e.value, e.user]));
  console.log(events.some((e) => e.value === value) ? `NODE WRITE LANDED (${value})` : `NODE WRITE DID NOT LAND (${value})`);
  process.exit(0);
}, 9000);
