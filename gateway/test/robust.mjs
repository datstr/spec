// The whole gateway against a stand-in node on an easy chain: malformed stratum does not stop it, every job
// it sends is different work, and a block found while the node is not answering still reaches the node.
//   node gateway/test/robust.mjs
import http from 'node:http'; import net from 'node:net'; import { spawn } from 'node:child_process'; import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { fileURLToPath } from 'node:url';
import { loadEngine, SCHEMA } from '../lib/engine.mjs';
let bad = 0; const is = (what, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`}`); };
const dsha = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest(), un = (h) => Buffer.from(h, 'hex'), rev = (b) => Buffer.from(b).reverse(), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { k } = await loadEngine({ network: 'btc:regtest' });
const submits = []; let down = 2; // submitblock fails this many times
const node = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)).on('end', () => {
  const { method, params } = JSON.parse(b), answer = (result) => res.end(JSON.stringify({ result, error: null }));
  if (method === 'getblockhash') return answer(k.params.genesisHash);
  if (method === 'getblockheader') return answer({ height: 100, hash: params[0], time: 1798285000 });
  if (method === 'getmininginfo') return answer({ warnings: [] });
  if (method === 'getblocktemplate') return answer({ height: 101, version: 0x20000000, previousblockhash: 'ab'.repeat(32), curtime: Math.floor(Date.now() / 1000), bits: '207fffff', target: '7fffff' + '00'.repeat(29), coinbasevalue: 5000000000, transactions: [], default_witness_commitment: '6a24aa21a9ed' + '00'.repeat(32) });
  if (method === 'submitblock') { submits.push(params[0]); if (down > 0) { down--; res.statusCode = 503; return res.end('Work queue depth exceeded'); } return answer(null); }
  answer(null);
}); });
await new Promise((r) => node.listen(0, '127.0.0.1', r));
const dir = mkdtempSync(join(tmpdir(), 'gw-robust-')); writeFileSync(join(dir, 'bitcoin.conf'), `rpcuser=u\nrpcpassword=p\n[regtest]\nrpcport=${node.address().port}\n`);
const free = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); }), port = await free(), api = await free();
const gw = spawn(process.execPath, [fileURLToPath(new URL('../serve.mjs', import.meta.url)), '--conf', join(dir, 'bitcoin.conf'), '--network', 'btc:regtest', '--pay', 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', '--port', port, '--api', api, '--diff', '0.00001', '--vardiff', 'off', '--refresh', '1', '--poll', '0.5'], { env: { ...process.env, HOME: dir, SCHEMA }, stdio: ['ignore', 'pipe', 'inherit'] });
let log = '', exited = false; gw.stdout.on('data', (d) => (log += d)); gw.on('exit', () => (exited = true));
for (let i = 0; i < 60 && !/ job /.test(log); i++) await sleep(100);
const miner = () => { const m = { jobs: [], replies: new Map(), en1: null, s: net.connect(port, '127.0.0.1') }; let b = ''; m.s.on('error', () => {}); m.s.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const o = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); if (o.method === 'mining.notify') m.jobs.push(o.params); else if (!o.method) { m.replies.set(o.id, o); if (o.id === 1 && o.result) m.en1 = o.result[1]; } } }); m.say = (o) => m.s.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\n'); return m; };

const rude = miner();
for (const l of ['null', '7', '[]', '"x"', '{"id":1,"method":"mining.submit","params":{}}', '{"id":2,"method":"mining.configure","params":null}', '{"id":3,"method":"mining.subscribe","params":[{"toString":1}]}', '{"id":4,"method":"mining.authorize","params":[{"toString":1}]}', '{"id":5,"method":{"toString":1}}', '{"id":6,"method":"mining.submit","params":[null,null,null]}']) rude.say(l);
await sleep(1500);
is('malformed messages: the gateway is still there and answering', [exited, rude.replies.size > 0 && (await fetch(`http://127.0.0.1:${api}/stats.json`)).status], [false, 200]);

const m = miner(); m.say({ id: 1, method: 'mining.subscribe', params: ['robust'] }); m.say({ id: 2, method: 'mining.authorize', params: ['bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'x'] });
for (let i = 0; i < 25; i++) { m.say({ id: 100 + i, method: 'mining.authorize', params: ['bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'x'] }); await sleep(120); } // each re-sends the job
const work = m.jobs.map((j) => JSON.stringify(j.slice(1, 7))); // everything but the id, ntime and the clean flag
is('every job sent is different work, whatever its time', [m.jobs.length > 25, new Set(work).size], [true, work.length]);

const [id, prev, c1, c2, , ver, bits, nt] = m.jobs.at(-1), en2 = '0000000000000001'; const root = dsha(un(c1 + m.en1 + en2 + c2));
const head = Buffer.concat([rev(un(ver)), ...prev.match(/.{8}/g).map((w) => rev(un(w))), root, rev(un(nt)), rev(un(bits))]); let nonce = 0, h;
for (; ; nonce++) { const n = Buffer.alloc(4); n.writeUInt32LE(nonce); h = rev(dsha(Buffer.concat([head, n]))).toString('hex'); if (h < '000186') break; } // difficulty 0.00001, about 43,000 tries
const t0 = Date.now(); m.say({ id: 900, method: 'mining.submit', params: ['u', id, en2, nt, nonce.toString(16).padStart(8, '0')] });
for (let i = 0; i < 40 && !m.replies.has(900); i++) await sleep(25);
is('the miner is answered at once', [m.replies.get(900)?.result, Date.now() - t0 < 1000], [true, true]);
for (let i = 0; i < 80 && !/accepted by the node/.test(log); i++) await sleep(100);
is('a block found while the node fails is offered again until it is taken', [submits.length, new Set(submits).size, /accepted by the node/.test(log)], [3, 1, true]);
is('and it was kept in a file meanwhile', readdirSync(join(dir, '.datstr')).filter((f) => f.startsWith('block-btc-regtest-101-' + h)).length, 1);
gw.kill(); m.s.destroy(); rude.s.destroy(); node.close(); node.closeAllConnections(); rmSync(dir, { recursive: true });
process.exit(bad ? 1 : 0);
