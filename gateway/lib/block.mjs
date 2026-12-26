// Build a block the datstr way from a getblocktemplate result: SPEC.md section 6.
// form: what follows the BIP34 height push in the scriptSig, the input's sequence and the lockTime,
// from the chain's work profile (lib/work.mjs); the defaults are the BLAKE2b gateway's original coinbase.
// What binds a share to its worker, and to the assignment it will be weighed by, before the work (SPEC 6.1):
// `assignment` is the event's id, or null for a block mined without one.
export const ZERO = '00'.repeat(32);
export function shareCommitment({ taggedHash, hexToBytes, bytesToHex }, worker, assignment, parentsRoot = ZERO) { return bytesToHex(taggedHash('datstr/share', hexToBytes(worker + parentsRoot + (assignment ?? ZERO)))); }

export function buildBlock({ k, hash, template: t, payScripts, worker = ZERO, assignment = null, parentsRoot = ZERO, split, form = {} }) {
  const { scriptSigTail = '0400000000', sequence = 0xffffffff, lockTime = 0 } = form;
  const { bytesToHex } = hash;
  const txs = t.transactions.map((x) => k.codec.decode('Transaction', x.data));
  const txids = t.transactions.map((x) => x.txid);
  // the split: what a coordinator dictates (SPEC 9); without one, the template value shared
  // equally across the payout scripts, rounding dust on the first output
  let outputs;
  if (split) outputs = split.map(([scriptPubKey, value]) => ({ value, scriptPubKey }));
  else {
    const each = Math.floor(t.coinbasevalue / payScripts.length);
    outputs = payScripts.map((scriptPubKey, i) => ({ value: i === 0 ? t.coinbasevalue - each * (payScripts.length - 1) : each, scriptPubKey }));
  }
  const nSplit = outputs.length;
  if (t.default_witness_commitment) outputs.push({ value: 0, scriptPubKey: t.default_witness_commitment });
  const commitment = shareCommitment(hash, worker, assignment, parentsRoot);
  outputs.push({ value: 0, scriptPubKey: '6a20' + commitment }); // OP_RETURN <32 bytes>, last
  const heightPush = (h) => { const out = []; let n = h; while (n > 0) { out.push(n & 0xff); n >>>= 8; } if (out.length && out[out.length - 1] & 0x80) out.push(0); return bytesToHex(Uint8Array.from([out.length, ...out])); };
  const scriptSig = heightPush(t.height) + scriptSigTail; // BIP34 height, then the profile's tail (BLAKE2b: a 4-byte push of zeros)
  const coinbase = {
    version: 2,
    inputs: [{ prevout: { txid: '00'.repeat(32), vout: 0xffffffff }, scriptSig, sequence }],
    outputs,
    witness: t.default_witness_commitment ? [['00'.repeat(32)]] : undefined,
    lockTime,
  };
  const cbTxid = k.codec.txid(coinbase);
  const header = {
    version: t.version, prevBlockHash: t.previousblockhash, merkleRoot: k.codec.merkleRoot([cbTxid, ...txids]),
    timeOnWire: t.curtime, bits: parseInt(t.bits, 16), nonce: 0, nonce2: 0, nonce3: 0, extranonce: '00'.repeat(16),
    timeOffset: 0, txCount: txs.length + 1, flags: 0, xorKeyMaskClearBits: 0, xorKey: '00'.repeat(16), height: t.height, mmRhs: '00'.repeat(32),
  };
  return { header, coinbase, cbTxid, transactions: [coinbase, ...txs], commitment, nSplit };
}
