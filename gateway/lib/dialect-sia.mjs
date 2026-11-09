// Stratum v1, Siacoin dialect, for BLAKE2b (v2 header) hardware and ratum's sia-test-miner.
//
// What the miner sees (SPEC.md section 7): an 8-byte extranonce1 and extranonce2_size 8, which
// together fill the header's 16-byte extranonce; a notify with a 35-byte coinb1 (three zero
// bytes and H2), an empty coinb2, no branches, the hidden prevblock and an 8-byte ntime field;
// a submit with extranonce2, the ntime field and an 8-byte nonce field. The two 8-byte fields
// are pairs of little-endian u32: nonce = (nonce, nonce2), ntime = (timeOffset, nonce3).
const hex8 = (n) => (n >>> 0).toString(16).padStart(8, '0');
const le32hex = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].map((b) => b.toString(16).padStart(2, '0')).join('');
const le = (h, at) => parseInt(h.slice(at, at + 8).match(/../g).reverse().join(''), 16);

export const siaDialect = {
  name: 'sia',
  // a miner that mines one share per job and then waits (ratum's sia-test-miner) gets the same job again under a new id
  oneSharePerJob: (agent) => /^sia-test-miner/.test(agent ?? ''),
  // 4 zero bytes then the session id, as ratum lays it out
  subscribe(c, sid) { c.en1 = '00000000' + hex8(sid); return [[['mining.notify', c.en1 + '1'], ['mining.set_difficulty', c.en1 + '2']], c.en1, 8]; },
  configure: () => ({}),
  notify: (job, v, clean) => [job.id, v.prevHidden, v.coinb1, '', [], '', v.bits, job.ntimeField ?? v.ntimeField, !!clean],
  // The same job under a new id, with the header's spare nonce3 (the high half of the ntime field)
  // set to the clone number, so a miner that restarts its search from zero finds a new nonce.
  clone: (job, n) => ({ ...job, id: `${job.id}${(n & 0xffff).toString(16).padStart(4, '0')}`, ntimeField: '00000000' + le32hex(n) }),
  submit(c, params) {
    const [, , en2, ntime, nonce] = params.map((p) => String(p ?? ''));
    if (!/^[0-9a-f]{16}$/i.test(en2) || !/^[0-9a-f]{16}$/i.test(ntime) || !/^[0-9a-f]{16}$/i.test(nonce)) return { error: [20, 'bad field size'] };
    return { fields: { extranonce: (c.en1 + en2).toLowerCase(), nonce: le(nonce, 0), nonce2: le(nonce, 8), timeOffset: le(ntime, 0), nonce3: le(ntime, 8) } };
  },
};
