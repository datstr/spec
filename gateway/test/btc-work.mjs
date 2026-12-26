// The SHA256d work profile, offline: a miner written here from the stratum v1 rules alone (its own
// hashing, nothing from the gateway) must arrive at the header, coinbase and block the gateway does.
//   node gateway/test/btc-work.mjs
import { createHash } from 'node:crypto';
import { loadEngine } from '../lib/engine.mjs'; import { workProfile } from '../lib/work.mjs'; import { buildBlock } from '../lib/block.mjs'; import { coinbaseBranches } from '../lib/merkle.mjs'; import { readConf } from '../lib/rpc.mjs';
let bad = 0; const is = (what, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`}`); };
const sha = (b) => createHash('sha256').update(b).digest(), dsha = (b) => sha(sha(b)), hex = (b) => Buffer.from(b).toString('hex'), un = (h) => Buffer.from(h, 'hex'), rev = (b) => Buffer.from(b).reverse();
const rnd = (n) => sha(Buffer.from(`fixed ${rnd.i = (rnd.i ?? 0) + 1}`)).subarray(0, n);

const engine = await loadEngine({ network: 'btc:testnet5' }), { k, hash, pow } = engine, P = workProfile({ k, hash, pow });
is('testnet5: plain sha256d work, with the consensus cleanup rule', [P.name, P.rules], ['sha256d', ['segwit', 'consensuscleanup']]);
const tx = (i) => ({ version: 2, inputs: [{ prevout: { txid: hex(rnd(32)), vout: i }, scriptSig: '', sequence: 0xffffffff }], outputs: [{ value: 1000 + i, scriptPubKey: '0014' + hex(rnd(20)) }], lockTime: 0 });
let same = 0, rolled = 0, ran = 0;
for (let n = 0; n < 9; n++) { // 0 to 8 transactions: every shape of the merkle branch
  const transactions = Array.from({ length: n }, (_, i) => { const t = tx(i); return { data: k.codec.encodeHex('Transaction', t), txid: k.codec.txid(t) }; });
  const t = { height: 10114 + n * 7000, version: 0x20000000, previousblockhash: hex(rnd(32)), curtime: 1798285000 + n, bits: '1a02dc71', coinbasevalue: 5000000000, transactions, default_witness_commitment: '6a24aa21a9ed' + hex(rnd(32)) };
  const b = buildBlock({ k, hash, template: t, payScripts: ['0014' + '11'.repeat(20)], form: P.coinbase(t) });
  const branches = coinbaseBranches([b.cbTxid, ...transactions.map((x) => x.txid)]), v = { block: b, branches, ...P.make(b, t, branches) };
  const base = { id: 'a', ntime: t.curtime, tag: n + 1 }, job = n % 3 ? P.dialect.clone(base, n) : base;
  const c = {}; const [, en1, en2size] = P.dialect.subscribe(c, 7 + n); if (n % 2) P.dialect.configure(c, [['version-rolling'], { 'version-rolling.mask': '1fffe000' }]);
  const [, prev, cb1, cb2, branch, version, bits, ntime] = P.dialect.notify(job, v, true);
  for (let i = 0; i < 20; i++) {
    ran++; const en2 = hex(rnd(en2size)), nonce = hex(rnd(4)), roll = i % 2 ? (rnd(4).readUInt32BE() & 0x1fffe000) >>> 0 : null;
    // the miner
    const coinbase = un(cb1 + en1 + en2 + cb2); let root = dsha(coinbase); for (const h of branch) root = dsha(Buffer.concat([root, un(h)]));
    const ver = roll == null ? parseInt(version, 16) : ((parseInt(version, 16) & ~0x1fffe000) | roll) >>> 0, vb = Buffer.alloc(4); vb.writeUInt32LE(ver);
    const header = Buffer.concat([vb, Buffer.concat(prev.match(/.{8}/g).map((w) => rev(un(w)))), root, rev(un(ntime)), rev(un(bits)), rev(un(nonce))]);
    // the gateway
    const r = P.dialect.submit(c, ['user', 'a', en2, ntime, nonce, ...(roll == null ? [] : [roll.toString(16).padStart(8, '0')])]), s = P.solve(v, r.fields, job);
    const ok = s.blockHash === hex(rev(dsha(header))) && k.codec.encodeHex('BlockHeader', s.header) === hex(header) && s.cbTxid === hex(rev(dsha(coinbase)))
      && s.coinbase.lockTime === t.height - 1 && s.coinbase.inputs[0].sequence !== 0xffffffff && s.transactions.length === n + 1 && s.header.prevBlockHash === t.previousblockhash;
    if (ok) { same++; if (roll != null) rolled++; }
  }
}
is('an independent miner gets the same header, hash and coinbase', [same, ran], [180, 180]);
is('also with rolled version bits, asked for or not', rolled, 90);
is('a malformed submit is refused', P.dialect.submit({ en1: '00000001' }, ['u', 'a', 'zz', '00', '00']).error?.[0], 20);
const blake = await loadEngine({ network: 'btc:testnet4-blake2b' }), B = workProfile(blake);
is('testnet4-blake2b keeps its own work', [B.name, B.dialect.name, B.rules], ['knots:blake2b-v2', 'sia', ['segwit', 'blake2b']]);
is('bitcoin.conf: own section first, then the common lines', readConf('rpcuser=u\nrpcport=1\n[main]\nrpcport=2\n[testnet5]\nrpcport=3\nrpcport=4', 'testnet5'), { rpcuser: 'u', rpcport: '3' });
process.exit(bad ? 1 : 0);
