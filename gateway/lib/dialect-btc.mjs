// Stratum v1, the ordinary Bitcoin dialect, for SHA256d ASICs (and anything that speaks to ckpool).
//
// What the miner sees: a 4-byte extranonce1 and extranonce2_size 8, which together fill a 12-byte
// push in the coinbase scriptSig, after a 4-byte tag that differs in every job sent; a notify with coinb1/coinb2 around that push, the coinbase's
// merkle branch (internal byte order), the version, bits and ntime as big-endian hex and the
// previous block hash with its 4-byte words in reverse order, as every SHA256d miner expects;
// a submit with extranonce2, ntime and nonce (big-endian hex) and, after mining.configure, the
// rolled version bits (BIP 310).
const hex8 = (n) => (n >>> 0).toString(16).padStart(8, '0');
export const VERSION_ROLLING_MASK = 0x1fffe000; // BIP 320: the bits a miner may roll

export const btcDialect = {
  name: 'btc',
  oneSharePerJob: () => false,
  subscribe(c, sid) { c.en1 = hex8(sid); return [[['mining.set_difficulty', c.en1], ['mining.notify', c.en1]], c.en1, 8]; },
  sidOf: (en1) => typeof en1 === 'string' && /^[0-9a-f]{8}$/i.test(en1) ? parseInt(en1, 16) : 0, // a session it asks to resume
  configure(c, params) {
    const exts = Array.isArray(params[0]) ? params[0] : [], opts = params[1] ?? {};
    const r = {};
    if (exts.includes('version-rolling')) {
      const asked = parseInt(String(opts['version-rolling.mask'] ?? 'ffffffff'), 16) >>> 0;
      c.versionMask = (asked & VERSION_ROLLING_MASK) >>> 0;
      r['version-rolling'] = true; r['version-rolling.mask'] = hex8(c.versionMask);
    }
    return r;
  },
  notify: (job, v, clean) => [job.id, v.prevStratum, v.coinb1.slice(0, v.tagAt) + hex8(job.tag) + v.coinb1.slice(v.tagAt + 8), v.coinb2, v.branchesLE, hex8(v.version), v.bits, hex8(job.ntime ?? v.ntime), !!clean],
  // The same job under a new id and a tag of its own in the coinbase (a fresh job's tag has the top bit
  // clear), so a miner that restarts its search from the same extranonce2 and nonce never repeats its work.
  clone: (job, n) => ({ ...job, id: `${job.id}${(n & 0xffff).toString(16).padStart(4, '0')}`, tag: (0x80000000 | n) >>> 0 }),
  submit(c, params) {
    const [, , en2, ntime, nonce, vbits] = params.map((p) => (p == null ? null : String(p)));
    if (!/^[0-9a-f]{16}$/i.test(en2 ?? '') || !/^[0-9a-f]{8}$/i.test(ntime ?? '') || !/^[0-9a-f]{8}$/i.test(nonce ?? '')) return { error: [20, 'bad field size'] };
    if (vbits != null && !/^[0-9a-f]{8}$/i.test(vbits)) return { error: [20, 'bad version bits'] };
    // BIP 310: version = (job version & ~mask) | (submitted & mask). Some firmware sends the whole
    // rolled version rather than just the bits, which the mask makes the same thing. Some never send
    // mining.configure and roll the BIP 320 bits anyway (a NexusS1/BM1373 via MRR, 2026-11-09): with
    // no mask negotiated, the BIP 320 mask is assumed, as other pools do.
    const rolled = vbits != null ? parseInt(vbits, 16) >>> 0 : null;
    return { fields: { extranonce: (c.en1 + en2).toLowerCase(), time: parseInt(ntime, 16) >>> 0, nonce: parseInt(nonce, 16) >>> 0, versionBits: rolled, versionMask: c.versionMask ?? VERSION_ROLLING_MASK } };
  },
};
