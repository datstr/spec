// How a chain's work is built, served and checked, chosen from the kernel's parameters for the
// network rather than written into the gateway. The proof-of-work hash (`powHash`: sha256d unless
// an overlay registers another) picks the header, the stratum dialect and the share check; the
// network's soft forks pick the template rules and the coinbase's form.
//
//   sha256d            80-byte header, ordinary stratum v1 (btc dialect), the extranonce in the
//                      coinbase scriptSig, the coinbase merkle branch sent to the miner
//   knots:blake2b-v2   164-byte v2 header (knots-blake2b overlay), Sia dialect, the extranonce in
//                      the header, H2 as coinb1
//
// A profile is { name, dialect, rules, coinbase(t), make(block, t), solve(variant, fields) }:
//   coinbase(t)        what buildBlock puts after the BIP34 height push, and the input's sequence
//                      and the transaction's lockTime
//   make(b, t, br)     the per-identity parts of a job: the header and what the dialect sends
//                      (br: the coinbase's merkle branch, display order)
//   solve(v, fields, job)   a submit turned into { header, blockHash, powBytes, coinbase, cbTxid,
//                      transactions }: the block it would be, and the hash it is judged by
import { siaDialect } from './dialect-sia.mjs';
import { btcDialect } from './dialect-btc.mjs';
import { rootFromBranches } from './merkle.mjs';

export function workProfile({ k, hash, pow }) {
  const params = k.params, powHash = params.powHash ?? 'sha256d';
  // BIP 54 (consensus cleanup): the template must be asked for with its rule, and the coinbase
  // must carry lockTime height-1 with a non-final sequence. Declared by the network's parameters.
  const bip54 = params.consensusCleanupHeight != null;
  const extraRules = bip54 ? ['consensuscleanup'] : [];
  if (powHash === 'knots:blake2b-v2') return blake2bProfile({ k, hash, pow, extraRules });
  if (powHash === 'sha256d') return sha256dProfile({ k, hash, extraRules });
  throw new Error(`no work profile for proof-of-work ${powHash} (${params['@id'] ?? params.name})`);
}

function blake2bProfile({ hash, pow, extraRules }) {
  const { hexToBytes, bytesToHex, taggedHash } = hash;
  return {
    name: 'knots:blake2b-v2', dialect: siaDialect, rules: ['segwit', 'blake2b', ...extraRules],
    coinbase: () => ({ scriptSigTail: '0400000000', sequence: 0xffffffff, lockTime: 0 }),
    make(b, t) {
      const prevHidden = taggedHash('Bitcoin prevblock header, hashed', hexToBytes(t.previousblockhash)); prevHidden.fill(0, 0, 6);
      const d = pow.hashHeaderV2Detailed(b.header);
      return { header: b.header, coinb1: '000000' + d.h2, prevHidden: bytesToHex(prevHidden), bits: t.bits, ntimeField: '00'.repeat(8) };
    },
    solve(v, fields) {
      const header = { ...v.header, ...fields };
      const d = pow.hashHeaderV2Detailed(header);
      return { header, blockHash: d.blockHash, powBytes: hexToBytes(d.blake2b2), coinbase: v.block.coinbase, cbTxid: v.block.cbTxid, transactions: v.block.transactions };
    },
  };
}

function sha256dProfile({ k, hash, extraRules }) {
  const { hexToBytes, bytesToHex } = hash;
  const rev = (h) => bytesToHex(hexToBytes(h).reverse());
  const TAG = '04' + '00'.repeat(4); // the job's tag: every job sent, a clone too, is different work
  const EN_BYTES = 12; // extranonce1 (4) + extranonce2 (8), one push in the scriptSig
  // a legacy-serialised coinbase: version (4) | 1 input | null prevout (36) | scriptSig length (1) | scriptSig ...
  const SCRIPTSIG_AT = (4 + 1 + 36 + 1) * 2;
  return {
    name: 'sha256d', dialect: btcDialect, rules: [...new Set(['segwit', 'consensuscleanup', ...extraRules])],
    // BIP 54's coinbase form (lockTime height-1, non-final sequence) is valid on every chain, so it is always used and
    // its rule always named: a node ignores a rule it does not know, and one enforcing BIP 54 gives no work without it
    coinbase: (t) => ({ scriptSigTail: TAG + EN_BYTES.toString(16).padStart(2, '0') + '00'.repeat(EN_BYTES), sequence: 0xfeffffff, lockTime: t.height - 1 }),
    make(b, t, branches) {
      const scriptSig = b.coinbase.inputs[0].scriptSig;
      const legacy = bytesToHex(k.codec.encode('Transaction', b.coinbase, { legacy: true }));
      if (legacy.slice(SCRIPTSIG_AT, SCRIPTSIG_AT + scriptSig.length) !== scriptSig) throw new Error('coinbase layout: scriptSig not where expected');
      const enAt = SCRIPTSIG_AT + scriptSig.length - EN_BYTES * 2;
      const prevStratum = t.previousblockhash.match(/.{8}/g).reverse().join(''); // the internal-order hash with each 4-byte word byte-swapped
      const header = { version: t.version, prevBlockHash: t.previousblockhash, merkleRoot: b.header.merkleRoot, time: t.curtime, bits: parseInt(t.bits, 16), nonce: 0 };
      return { header, coinb1: legacy.slice(0, enAt), tagAt: enAt - 10 /* tag, then the push opcode */, coinb2: legacy.slice(enAt + EN_BYTES * 2), enStart: scriptSig.length - EN_BYTES * 2,
        prevStratum, version: t.version, bits: t.bits, ntime: t.curtime, branchesLE: branches.map(rev) };
    },
    solve(v, fields, job) {
      const cb = v.block.coinbase, in0 = cb.inputs[0];
      const scriptSig = in0.scriptSig.slice(0, v.enStart - 10) + job.tag.toString(16).padStart(8, '0') + in0.scriptSig.slice(v.enStart - 2, v.enStart) + fields.extranonce + in0.scriptSig.slice(v.enStart + EN_BYTES * 2);
      const coinbase = { ...cb, inputs: [{ ...in0, scriptSig }, ...cb.inputs.slice(1)] };
      const cbTxid = k.codec.txid(coinbase);
      const mask = fields.versionMask >>> 0;
      const version = fields.versionBits != null ? ((v.version & ~mask) | (fields.versionBits & mask)) >>> 0 : v.version;
      const header = { version, prevBlockHash: v.header.prevBlockHash, merkleRoot: rootFromBranches(cbTxid, v.branches), time: fields.time, bits: v.header.bits, nonce: fields.nonce };
      const blockHash = k.codec.blockHash(header); // the chain's own proof-of-work hash: sha256d here
      return { header, blockHash, powBytes: hexToBytes(blockHash), coinbase, cbTxid, transactions: [coinbase, ...v.block.transactions.slice(1)] };
    },
  };
}
