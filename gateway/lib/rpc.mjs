// JSON-RPC to a local node, configured from its bitcoin.conf (cookie or rpcuser/rpcpassword).
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const SUBDIR = { 'btc:mainnet': '', 'btc:mainnet-blake2b': '', 'btc:testnet4': 'testnet4', 'btc:testnet4-blake2b': 'testnet4', 'btc:regtest': 'regtest', 'btc:regtest-blake2b': 'regtest', 'btc:testnet5': 'testnet5' };
const PORT = { '': 8332, testnet4: 48332, regtest: 18443, testnet5: 18352 };

export async function makeRpc(confPath, network) {
  const HOME = homedir();
  const conf = Object.fromEntries((await readFile(resolve(confPath.replace(/^~/, HOME)), 'utf8')).split('\n')
    .map((l) => l.replace(/#.*/, '').trim()).filter((l) => l.includes('=')).map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
  const subdir = SUBDIR[network] ?? '';
  const datadir = resolve((conf.datadir ?? '~/.bitcoin').replace(/^~/, HOME));
  // The cookie is read on every call: a node writes a new one each time it starts, and a gateway that
  // kept the old one was refused (401, an empty body) until it was restarted itself (2026-11-06, 11-08).
  const cookie = `${datadir}/${subdir ? subdir + '/' : ''}.cookie`;
  const auth = async () => conf.rpcuser ? `${conf.rpcuser}:${conf.rpcpassword}` : (await readFile(cookie, 'utf8')).trim();
  const url = `http://${conf.rpcbind ?? '127.0.0.1'}:${conf.rpcport ?? PORT[subdir]}/`;
  let id = 0;
  const rpc = async (method, ...params) => {
    const headers = { authorization: 'Basic ' + Buffer.from(await auth()).toString('base64'), 'content-type': 'application/json' };
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '1.0', id: ++id, method, params }) });
    if (r.status === 401) throw new Error(`${method}: the node refused our credentials (401)${conf.rpcuser ? '' : ` with the cookie at ${cookie}`}`);
    const j = await r.json();
    if (j.error) { const e = new Error(`${method}: ${j.error.message}`); e.code = j.error.code; throw e; }
    return j.result;
  };
  rpc.url = url;
  return rpc;
}
