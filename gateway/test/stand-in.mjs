// What the gateway tests share: a stand-in node over HTTP, the gateway itself as a child process in a
// directory of its own, and a stratum client written from the protocol alone.
import http from 'node:http'; import net from 'node:net'; import { spawn } from 'node:child_process'; import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { fileURLToPath } from 'node:url';
import { loadEngine, SCHEMA } from '../lib/engine.mjs';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(cond, ms = 8000) { for (const end = Date.now() + ms; Date.now() < end;) { if (cond()) return true; await sleep(25); } return false; }
export function checker() { const t = { bad: 0, is(what, got, want) { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) t.bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`}`); } }; return t; }
export const dsha = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest(), un = (h) => Buffer.from(h, 'hex'), rev = (b) => Buffer.from(b).reverse();
export const ADDRESS = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

// a node on regtest at height 100 with an empty mempool; `submit(hex)` answers submitblock, or throws for a 503
export async function standInNode({ bits, target, submit = () => null }) {
  const { k } = await loadEngine({ network: 'btc:regtest' });
  const node = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)).on('end', () => {
    const { method, params } = JSON.parse(b), answer = (result) => res.end(JSON.stringify({ result, error: null }));
    if (method === 'getblockhash') return answer(k.params.genesisHash);
    if (method === 'getblockheader') return answer({ height: 100, hash: params[0], time: 1798285000 });
    if (method === 'getblocktemplate') return answer({ height: 101, version: 0x20000000, previousblockhash: 'ab'.repeat(32), curtime: Math.floor(Date.now() / 1000), bits, target, coinbasevalue: 5000000000, transactions: [], default_witness_commitment: '6a24aa21a9ed' + '00'.repeat(32) });
    if (method === 'submitblock') { try { return answer(submit(params[0])); } catch (e) { res.statusCode = 503; return res.end(e.message); } }
    answer(method === 'getmininginfo' ? { warnings: [] } : null);
  }); });
  const port = await listen(node); return { port, close() { node.close(); node.closeAllConnections(); } };
}

export async function startGateway(node, flags) {
  const dir = mkdtempSync(join(tmpdir(), 'gw-test-')); writeFileSync(join(dir, 'bitcoin.conf'), `rpcuser=u\nrpcpassword=p\n[regtest]\nrpcport=${node.port}\n`);
  const free = async () => { const s = net.createServer(), p = await listen(s); await new Promise((r) => s.close(r)); return p; };
  const g = { dir, port: await free(), api: await free(), log: '', exited: false };
  g.proc = spawn(process.execPath, [fileURLToPath(new URL('../serve.mjs', import.meta.url)), '--conf', join(dir, 'bitcoin.conf'), '--network', 'btc:regtest', '--pay', ADDRESS, '--port', g.port, '--api', g.api, '--poll', '0.5', ...flags], { env: { ...process.env, HOME: dir, SCHEMA }, stdio: ['ignore', 'pipe', 'inherit'] });
  g.proc.stdout.on('data', (d) => (g.log += d)); g.proc.on('exit', () => (g.exited = true));
  g.stop = () => { g.proc.kill(); rmSync(dir, { recursive: true, force: true }); };
  await until(() => / job /.test(g.log)); return g;
}

export function miner(port) {
  const m = { jobs: [], replies: new Map(), en1: null, diff: null, s: net.connect(port, '127.0.0.1') }; let b = '';
  m.s.on('error', () => {}); m.s.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\n')) >= 0) { const o = JSON.parse(b.slice(0, i)); b = b.slice(i + 1);
    if (o.method === 'mining.notify') m.jobs.push(o.params); else if (o.method === 'mining.set_difficulty') m.diff = o.params[0]; else if (!o.method) { m.replies.set(o.id, o); if (o.id === 1 && o.result) m.en1 = o.result[1]; } } });
  m.say = (o) => m.s.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\n');
  m.login = (user, pass = 'x') => { m.say({ id: 1, method: 'mining.subscribe', params: ['test'] }); m.say({ id: 2, method: 'mining.authorize', params: [user, pass] }); };
  // work on the latest job until a hash is below `limit` (hex, display order), then submit it as `id`
  m.mine = (id, limit) => { const [job, prev, c1, c2, , ver, bits, nt] = m.jobs.at(-1), en2 = '0000000000000001';
    const head = Buffer.concat([rev(un(ver)), ...prev.match(/.{8}/g).map((w) => rev(un(w))), dsha(un(c1 + m.en1 + en2 + c2)), rev(un(nt)), rev(un(bits)), Buffer.alloc(4)]);
    for (let nonce = 0; ; nonce++) { head.writeUInt32LE(nonce, 76); const h = rev(dsha(head)).toString('hex'); if (h < limit) { m.say({ id, method: 'mining.submit', params: ['u', job, en2, nt, nonce.toString(16).padStart(8, '0')] }); return h; } } };
  return m;
}
