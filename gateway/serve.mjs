#!/usr/bin/env node
// datstr gateway: getblocktemplate from your own node → datstr coinbase → stratum jobs → shares →
// blocks submitted to your own node. No coordinator yet: the split is the payout addresses given.
//
//   node gateway/serve.mjs --conf <bitcoin.conf> --network btc:testnet4-blake2b --pay <addr>[,<addr>]
//                          [--port 3333] [--diff 1] [--poll 2] [--refresh 30] [--worker <hex>] [--activation N]
//                          [--stop-height N] [--min-bits 1d00ffff] [--window 1200] [--api 3334]
//                          [--pool ws://host:port/ws] [--key <hex>] [--key-file <path>]
//                          [--vardiff on|off] [--vardiff-target 10] [--vardiff-min 0.0001] [--vardiff-max 1000000]
//                          [--descriptor <file> --delegation <file>]
//
// --descriptor F   a miner descriptor (kind 33401) signed by a master key, with
// --delegation F   a delegation (kind 33402) from that master to this gateway's worker key,
//                  both made by gateway/delegate.mjs where the master key lives. The
//                  coordinator then credits the master and the gateway never holds its key.
//                  Without them the worker is its own master, paid at --pay.
//
// --diff D         the difficulty every miner starts at (ratum's convention: 1 expects 2^32 hashes).
// --vardiff        on by default: each connection's difficulty moves so it sends a share about
//                  every --vardiff-target seconds. A miner sets its own with d=<n> in the password:
//                  without a pool it is pinned there, with one it is the least the pool assigns it.
//
// --pool URL       a datstr coordinator. The gateway signs shares with its worker key, follows
//                  the coordinator's coinbase split, and falls back to solo work while it is
//                  unreachable. --key-file (default ~/.datstr/<network>.key) holds the key,
//                  created on first run; --key overrides it.
//
// --api N          serve a status page at http://127.0.0.1:N/ and its data at /stats.json
//
// --window S       testnet4: serve a minimum-difficulty job only S seconds after the tip (the rule allows
//                  1200). Longer stretches the epoch, which lowers the real difficulty at the next
//                  retarget, up to the 4x clamp at 56 days. Real-difficulty jobs are never held.
// --stop-height N  never mine a height above N: jobs stop and clients are told nothing new.
//                  For testnet4 before the 151,200 retarget: --stop-height 151198.
// --min-bits X     accepted for compatibility; no longer holds work. Miners never idle, so
//                  holding only made their shares stale. Work is served at every difficulty.
import { homedir } from 'node:os';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { makeRpc } from './lib/rpc.mjs';
import { loadEngine } from './lib/engine.mjs';
import { buildBlock } from './lib/block.mjs';
import { workProfile } from './lib/work.mjs';
import { targetForDifficulty, difficultyOfTarget, meets } from './lib/target.mjs';
import { difficultyOf } from './lib/split.mjs';
import { StratumServer } from './stratum.mjs';
import { scriptToAddress } from './lib/address.mjs';
import { signEvent, randomKey, pubkeyOf, verifyEvent, content as contentOf, signAuth, signConsent, verifyConsent } from './lib/nostr.mjs';
import { coinbaseBranches } from './lib/merkle.mjs';
import { scaleSplit } from './lib/split.mjs';
import { addressIdentity, delegatedIdentity, workerForMaster, consentForMaster } from './lib/identity.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { SCHEMA } from './lib/engine.mjs';
const { attachWsServer } = await import(`${SCHEMA}/codec/ws.js`);
import { execSync } from 'node:child_process';

const args = Object.fromEntries(process.argv.slice(2).map((a, i, all) => a.startsWith('--') ? [a.slice(2), all[i + 1] === undefined || all[i + 1].startsWith('--') ? true : all[i + 1]] : []).filter(Boolean));
const NETWORK = args.network ?? 'btc:testnet4-blake2b';
const DIFF = Number(args.diff ?? 1), POLL = Number(args.poll ?? 2) * 1000, REFRESH = Number(args.refresh ?? 30) * 1000;
const STOP = args['stop-height'] ? Number(args['stop-height']) : Infinity;
const WINDOW = args['window'] != null ? Number(args['window']) : null;
const MIN_BITS = args['min-bits'] ? String(args['min-bits']).toLowerCase() : null;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const rpc = await makeRpc(args.conf ?? '~/knots-testnet4/bitcoin.conf', NETWORK);
const { k, pow, hash, script } = await loadEngine({ network: NETWORK, activationHeight: Number(args.activation ?? 0), headline: args.headline ?? '' });
const { hexToBytes, bytesToHex, taggedHash } = hash;
// the chain's work (template rules, coinbase form, header, stratum dialect, share check) comes from the kernel's network parameters
const PROFILE = workProfile({ k, hash, pow });
const RULES = PROFILE.rules;
const payAddrs = (args.pay ?? (await readFile(`${homedir()}/knots-testnet4/miner-addresses.txt`, 'utf8')).trim().split('\n')[0]).split(',').map((s) => s.trim());
const payScripts = payAddrs.map((a) => { const s = script.addressToScript(a, k.params); if (!s) throw new Error(`bad address for ${NETWORK}: ${a}`); return s; });
const VARDIFF = args.vardiff === 'off' ? null : { targetSeconds: Number(args['vardiff-target'] ?? 10), min: Number(args['vardiff-min'] ?? 0.0001), max: Number(args['vardiff-max'] ?? 1e6) };

// --- the worker key and the coordinator (SPEC 4, 8, 9) ---
let KEY = args.key;
if (!KEY) {
  const f = (args['key-file'] ?? `~/.datstr/${NETWORK.replace(/[^a-z0-9]+/gi, '-')}.key`).replace(/^~/, homedir());
  if (existsSync(f)) KEY = (await readFile(f, 'utf8')).trim();
  else { KEY = randomKey(); await mkdir(f.replace(/\/[^/]+$/, ''), { recursive: true }); await writeFile(f, KEY + '\n', { mode: 0o600 }); log(`new worker key written to ${f}`); }
}
const WORKER = pubkeyOf(KEY);
const pool = { url: args.pool ?? null, ws: null, connected: false, pubkey: null, splits: new Map(), acked: 0, refused: 0, lastAck: null, backoff: 1000 };
const DESCRIPTOR = args.descriptor ? JSON.parse(await readFile(args.descriptor, 'utf8')) : null;
const DELEGATION = args.delegation ? JSON.parse(await readFile(args.delegation, 'utf8')) : null;
if (DESCRIPTOR && !verifyEvent(DESCRIPTOR)) throw new Error('--descriptor does not verify');
if (DELEGATION && (!verifyEvent(DELEGATION) || (contentOf(DELEGATION)?.worker ?? '').toLowerCase() !== WORKER)) throw new Error(`--delegation does not verify or is not for this worker ${WORKER}`);
if (DELEGATION && !verifyConsent(DELEGATION)) throw new Error(`--delegation carries no valid consent from this worker: make it with the consent gateway/consent.mjs prints for the master`);
if ((DESCRIPTOR && !DELEGATION) || (!DESCRIPTOR && DELEGATION)) throw new Error('--descriptor and --delegation go together');
const MASTER = DESCRIPTOR ? DESCRIPTOR.pubkey : WORKER;
const MASTER_PAYOUT = DESCRIPTOR ? (contentOf(DESCRIPTOR)?.payout?.[NETWORK] ?? '').toLowerCase() : payScripts[0];
if (DESCRIPTOR && !MASTER_PAYOUT) throw new Error(`--descriptor has no payout for ${NETWORK}`);
// the lowest difficulty this gateway serves, when it was given one: stated to the pool, which weighs work at what it assigned (SPEC 8.4)
const FLOOR = args['vardiff-min'] != null && VARDIFF ? VARDIFF.min : 0;
const descriptor = () => DESCRIPTOR ?? signEvent(KEY, { kind: 33401, tags: [['d', WORKER], ['chain', NETWORK]], content: { chain: NETWORK, payout: { [NETWORK]: payScripts[0] }, ...(FLOOR ? { minDifficulty: FLOOR } : {}) } });
// --- identities (SPEC 7): the gateway's own, one per address a client brings, one per delegating master ---
const gatewayIdentity = { mode: 'gateway', key: KEY, pubkey: WORKER, master: MASTER, payout: MASTER_PAYOUT, address: payAddrs[0], get descriptor() { return descriptor(); }, delegation: DELEGATION };
const identities = new Map(); // master pubkey → identity, every one the pool has been told about
// SPEC 8.4: the pool's assignment per master fixes the target its shares are judged and weighed at
const assignments = new Map(); // master pubkey → { id, target, targetBytes, diff, from }
const masterOf = (c) => c.identity?.master ?? MASTER;
// a pooled connection mines at its master's assignment: the coordinator's vardiff is the vardiff, and a brief
// flood at a low assignment is the signal it needs to jump; the gateway's flood guard only keeps the process alive.
// It is always pinned there: left on local vardiff it would drift above its assignment and be under-credited (#6).
// The miner's own minimum is in the assignment already. Where the pool cannot know it (a delegated miner states it in
// the descriptor it signs itself; an older coordinator), the assignment still holds: work above it is not credited.
// What a client's work commits to is its identity's worker and the assignment it is weighed by, so the same
// difficulty under another assignment is other work all the same.
const workKey = (id, a) => `${id.pubkey}:${id.payout}:${a?.id ?? 'none'}`;
function applyAssignment(c) {
  const a = assignments.get(masterOf(c)); if (!a || !c.subscribed) return;
  const d = Math.max(stratum.vardiff?.min ?? 0, Math.min(a.diff, current?.netDiff ?? Infinity));
  if (c.minerDiff > a.diff * 1.01 && !c.warned) { c.warned = true; log(`stratum: ${c.remote} asked for ${c.minerDiff} or more and is assigned ${a.diff}`); }
  c.floorDiff = null; c.fixedDiff = d; stratum.setDiff(c, d, 'pool assignment');
  if (current && current.splitId !== 'solo' && a.from <= current.height && c.work !== workKey(c.identity ?? gatewayIdentity, a)) stratum.renotify(c, true);
}
function onAssignment(ev) {
  if (!ev || ev.kind !== 23402 || !verifyEvent(ev) || (pool.pubkey && ev.pubkey !== pool.pubkey)) return log('pool: assignment with a bad signature ignored');
  const c = contentOf(ev); if (!c || c.chain !== NETWORK || !/^[0-9a-f]{64}$/i.test(c.target ?? '') || !/^[0-9a-f]{64}$/i.test(c.master ?? '')) return log('pool: malformed assignment ignored');
  const a = { id: ev.id, master: c.master, target: c.target.toLowerCase(), targetBytes: hexToBytes(c.target), diff: difficultyOf(c.target), from: Number(c.from ?? 0) };
  const old = assignments.get(a.master); if (old && (old.from > a.from || (old.from === a.from && old.at > ev.created_at))) return;
  a.at = ev.created_at; assignments.set(a.master, a);
  log(`pool: assignment for ${a.master.slice(0, 12)}…: difficulty ${a.diff} from h${a.from}`);
  for (const cl of stratum.clients) if (masterOf(cl) === a.master) applyAssignment(cl);
}
function poolRegister(id) { if (id.master === MASTER) return; poolSend({ type: 'register', descriptor: id.descriptor, ...(id.delegation ? { delegation: id.delegation } : {}) }); }
const roundUp = (d) => { const e = 10 ** Math.floor(Math.log10(d)), m = d / e; return Number(((m <= 1.0001 ? 1 : m <= 2.0001 ? 2 : m <= 5.0001 ? 5 : 10) * e).toPrecision(3)); };
// A name that is no address of this chain but was plainly meant as one: another chain's, or mistyped. Its work would
// be paid to the gateway without a word, so it is refused. A short name (rig1, x) is a miner of the gateway's own.
const meantAsAddress = (name) => name.length > 25 || /^(bc|tb|bcrt)1/i.test(name);
function identityForAddress(address, minimum = 0) {
  // the gateway's own floor covers a lower one; rounded up to 1, 2 or 5 times a power of ten, so that an address
  // has a few dozen identities at most, whatever its clients send
  minimum = minimum > Math.max(FLOOR, VARDIFF?.min ?? 0.0001) ? roundUp(Math.min(minimum, 1e8)) : 0;
  const spk = script.addressToScript(address, k.params); if (!spk) return null;
  for (const id of identities.values()) if (id.mode === 'address' && id.address === address && id.minimum === minimum) return id;
  const id = addressIdentity({ hash, gatewayKey: KEY, chain: NETWORK, address, payout: spk, minimum, floor: FLOOR });
  identities.set(id.master, id); poolRegister(id); log(`identity: address ${address.slice(0, 14)}… mines as worker ${id.pubkey.slice(0, 12)}…, paid there${minimum ? `, at difficulty ${minimum} or more` : ''}`);
  return id;
}
function identityForDelegation(desc, deleg) {
  const id = delegatedIdentity({ hash, gatewayKey: KEY, chain: NETWORK, descriptor: desc, delegation: deleg });
  const old = identities.get(id.master);
  if (!old || old.descriptor.created_at < id.descriptor.created_at) { identities.set(id.master, id); poolRegister(id); log(`identity: master ${id.master.slice(0, 12)}… delegated to worker ${id.pubkey.slice(0, 12)}…, paid at its descriptor's script`); }
  return identities.get(id.master);
}
// For the split guard (SPEC 9.3): the seq of every share the coordinator credited to THIS
// gateway's own master. Shares forwarded on behalf of other identities (an address a miner
// brought, a delegating master) are theirs, not ours: counting them here made the guard see
// "my shares" in every window and refuse any split that, correctly, paid our master nothing.
const ackedSeqs = [];
const sentBy = new Map(); // share event id -> master it was forwarded for, until its ack arrives
let mastersKnown = { at: 0, scripts: new Set() };
async function knownScripts(now = false) {
  if (!now && Date.now() - mastersKnown.at < 60000) return mastersKnown.scripts;
  // a list that does not come, or comes as an error, leaves the one we have: an empty one would let every script pass
  try { const r = await fetch(pool.url.replace(/^ws/, 'http').replace(/\/ws$/, '/masters.jsonl'), { signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); const t = await r.text(); mastersKnown = { at: Date.now(), scripts: new Set(t.split('\n').filter(Boolean).map((l) => JSON.parse(l).payout)) }; } catch {}
  return mastersKnown.scripts;
}
function poolConnect() {
  if (!pool.url) return;
  let ws; try { ws = new WebSocket(pool.url); } catch (e) { log(`pool: ${e.message}`); return setTimeout(poolConnect, pool.backoff); }
  pool.ws = ws;
  ws.onopen = () => { pool.connected = true; pool.backoff = 1000; log(`pool: connected to ${pool.url} as worker ${WORKER.slice(0, 16)}…${DESCRIPTOR ? ` for master ${MASTER.slice(0, 16)}…` : ''}`); ws.send(JSON.stringify({ type: 'hello', auth: signAuth(KEY, pool.url), descriptor: descriptor(), ...(DELEGATION ? { delegation: DELEGATION } : {}), agent: VERSION })); const here = new Set([...stratum.clients].map(masterOf)); for (const m of [...identities.keys()]) if (!here.has(m)) identities.delete(m); /* only who is connected is told again */ for (const id of identities.values()) poolRegister(id); };
  ws.onmessage = async (e) => {
    const raw = typeof e.data === 'string' ? e.data : e.data instanceof Blob ? await e.data.text() : Buffer.from(e.data).toString();
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'welcome') {
      pool.pubkey = m.pool?.pubkey ?? null; if (m.split) onSplit(m.split); log(`pool: welcome from ${pool.pubkey?.slice(0, 16)}…`);
      // never serve a difficulty the pool would refuse: its floor becomes vardiff's floor
      const floor = Number(contentOf(m.pool)?.minDifficulty);
      const start = Number(contentOf(m.pool)?.startDifficulty);
      if (start > 0) stratum.difficulty = Math.max(stratum.difficulty, start); // a new connection is offered the pool's starting difficulty, never a target far below it: a big rig floods itself before its first assignment arrives
      if (floor > 0 && stratum.vardiff && stratum.vardiff.min < floor) { stratum.vardiff.min = floor; log(`pool: minimum difficulty ${floor}, vardiff floor raised to it`); for (const c of stratum.clients) if (c.subscribed && c.diff < floor) stratum.setDiff(c, floor, 'pool minimum'); }
    }
    else if (m.type === 'split') onSplit(m.event);
    else if (m.type === 'assignment') onAssignment(m.event);
    else if (m.type === 'ack') { const c = contentOf(m.event) ?? {}; if (c.result === 'ok') { pool.acked++; const by = sentBy.get(c.share); sentBy.delete(c.share); if (c.seq && by === MASTER) { ackedSeqs.push(c.seq); if (ackedSeqs.length > 10000) ackedSeqs.shift(); } } else pool.refused++; pool.lastAck = c; if (c.result !== 'ok') log(`pool: share refused: ${c.result}${c.detail ? ' (' + c.detail + ')' : ''}`); }
    else if (m.type === 'error') log(`pool: error ${m.error}`);
  };
  ws.onclose = () => { if (pool.connected) log(`pool: disconnected, solo work until it is back`); pool.connected = false; pool.ws = null; pool.backoff = Math.min(pool.backoff * 2, 30000); setTimeout(poolConnect, pool.backoff); if (current) refresh(true).catch(() => {}); };
  ws.onerror = () => {};
}
async function onSplit(ev) {
  if (!verifyEvent(ev) || (pool.pubkey && ev.pubkey !== pool.pubkey)) return log('pool: split with a bad signature ignored');
  const c = contentOf(ev); if (!c || c.chain !== NETWORK) return;
  // the guard (SPEC 9.3): a split that leaves this master out while its shares are in the window,
  // or that pays a script no master registered, is refused and the gateway mines solo for that height
  const outs = Array.isArray(c.outputs) ? c.outputs : [];
  const w = c.window ?? {};
  const mine = w.from != null && w.to != null && ackedSeqs.some((q) => q >= w.from && q <= w.to);
  const paysMe = outs.some(([spk]) => spk === MASTER_PAYOUT);
  if (outs.some((o) => !/^([0-9a-f]{2}){2,100}$/.test(o?.[0]))) { pool.splits.delete(c.height); return log(`pool: split for h${c.height} REFUSED: it pays something that is not a script; solo for this height`); }
  if (outs.length && mine && !paysMe) { pool.splits.delete(c.height); return log(`pool: split for h${c.height} REFUSED: my shares are in its window but it pays my master nothing; solo for this height`); }
  if (outs.length) {
    let known = await knownScripts();
    const unknown = () => outs.filter(([spk]) => !known.has(spk) && spk !== MASTER_PAYOUT);
    // a miner that joined since the last look is no stranger: look again before refusing
    let strangers = unknown(); if (known.size && strangers.length) { known = await knownScripts(true); strangers = unknown(); }
    if (known.size && strangers.length) { pool.splits.delete(c.height); return log(`pool: split for h${c.height} REFUSED: pays ${strangers.length} script(s) no master registered (${strangers[0][0].slice(0, 20)}…); solo for this height`); }
  }
  pool.splits.set(c.height, { id: ev.id, outputs: c.outputs, event: ev });
  for (const h of [...pool.splits.keys()]) if (h < c.height - 4) pool.splits.delete(h);
  log(`pool: split for h${c.height}, ${c.outputs.length} outputs`);
  if (current && current.height === c.height && current.splitId !== ev.id) refresh(true).catch(() => {});
}
function poolSend(obj) { if (pool.connected && pool.ws) pool.ws.send(JSON.stringify(obj)); }
poolConnect();

// job ids do not repeat across restarts: a proxy that maps our ids to its own keeps the old mapping for one it has
// seen, and puts its rig back on a dead job. They count from the clock in seconds, which is ahead of any earlier run.
let jobSeq = Math.floor(Date.now() / 1000) & 0x7fffffff, current = null, seen = new Set();
const stats = { shares: 0, rejected: 0, blocks: 0, diff: 0, rejectedDiff: 0 };
const started = Date.now();
let VERSION = 'datstr-gateway/0.0.1';
try { VERSION += '/' + execSync('git rev-parse --short HEAD', { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
const history = []; // [unix seconds, hashes per second], one sample a minute, a day kept
let nodeWarnings = [];
const blocks = []; // found blocks, newest first
const recent = []; // [time, difficulty] of accepted shares, for the hashrate estimate
const clientStats = new WeakMap();
const cstat = (c) => { let x = clientStats.get(c); if (!x) { x = { shares: 0, rejected: 0, diff: 0, rejectedDiff: 0, lastShare: null, since: Date.now(), recent: [] }; clientStats.set(c, x); } return x; };
const rateOf = (samples, now) => { const cut = now - 600000; while (samples.length && samples[0][0] < cut) samples.shift(); const from = Math.max(cut, started); return samples.reduce((a, [, d]) => a + d * 4294967296, 0) / Math.max(1, (now - from) / 1000); };

function makeJob(t) {
  const sp = pool.connected ? pool.splits.get(t.height) : null;
  // an empty split (the window has no shares yet) says: pay your own master alone, and the
  // share still names the split, so it is credited and the window fills
  const split = sp && sp.outputs.length ? scaleSplit(sp.outputs, t.coinbasevalue) : null;
  // one block per identity and assignment: the commitment names both, and solo pays the identity. A variant's key
  // says which it is, so a share is judged against the work it was mined on, whatever was assigned since.
  const variants = new Map();
  const build = (id) => {
    const a = sp ? assignments.get(id.master) : null, assignment = a && a.from <= t.height ? a : null, key = workKey(id, assignment);
    if (!variants.has(key)) {
      const b = buildBlock({ k, hash, template: t, payScripts: [id.payout], worker: id.pubkey, assignment: assignment?.id, split, form: PROFILE.coinbase(t) });
      const branches = coinbaseBranches([b.cbTxid, ...t.transactions.map((x) => x.txid)]);
      const made = PROFILE.make(b, t, branches); b.header = made.header;
      variants.set(key, { key, identity: id, assignment, block: b, branches, ...made });
    }
    return variants.get(key);
  };
  const base = build(gatewayIdentity);
  return {
    id: (++jobSeq).toString(16).padStart(8, '0'), height: t.height, prev: t.previousblockhash, template: t, block: base.block,
    prevHidden: base.prevHidden, coinb1: base.coinb1, bits: t.bits, ntimeField: '00'.repeat(8), ntime: t.curtime, tag: jobSeq & 0x7fffffff,
    networkTarget: hexToBytes(t.target), netDiff: difficultyOf(t.target), made: Date.now(), splitId: sp ? sp.id : 'solo',
    branches: base.branches, variant: (c, key) => variants.get(key) ?? build(c?.identity ?? gatewayIdentity),
  };
}

// One block per height. Once the node accepts a block, further solutions for that height are competing
// blocks for a height already won and are not submitted. Submissions are serialised: a rig on a
// minimum-difficulty target solves a block per share, and a burst of parallel submitblock calls once
// overflowed the node's work queue and exhausted its file descriptors.
let solvedHeight = -1; let submitQueue = Promise.resolve(); let skipNoted = -1;
// A block is worth more than anything else here: when the node does not answer (restarting, busy, slow) it is
// kept in a file and offered again until the node does, for ten minutes. The miner is not kept waiting for it.
const BLOCK_TRIES = 300, BLOCK_WAIT = 2000;
async function submitBlock({ job, hex, hash, user, master, coinbase, block }) {
  if (job.height <= solvedHeight) return;
  let r, file = null;
  for (let n = 1; ; n++) {
    try { r = await rpc('submitblock', hex); if (r === 'duplicate' && file) r = null; /* an earlier try did arrive */ break; }
    catch (e) {
      if (!file) {
        file = `${homedir()}/.datstr/block-${NETWORK.replace(/[^\w-]/g, '-')}-${job.height}-${hash}.hex`;
        try { await mkdir(file.replace(/\/[^/]+$/, ''), { recursive: true }); await writeFile(file, hex); } catch (w) { log(`BLOCK ${hash}: cannot write ${file}: ${w.message}`); }
        log(`BLOCK ${hash} height ${job.height}: ${e.message}; kept in ${file}, trying again`);
      }
      if (n >= BLOCK_TRIES || (e.code != null && e.code !== -28 && e.code !== -10)) return /* the node answered, and not that it is still starting */ log(`BLOCK ${hash} height ${job.height} NOT SUBMITTED after ${n} tries: submitblock the contents of ${file} by hand`);
      await new Promise((res) => setTimeout(res, BLOCK_WAIT));
    }
  }
  if (r === null) solvedHeight = Math.max(solvedHeight, job.height);
  blocks.unshift({ height: job.height, hash, time: Math.floor(Date.now() / 1000), user, master, coinbase, commitment: block.commitment, value: job.template.coinbasevalue, txs: block.transactions.length, accepted: r === null, result: r });
  if (blocks.length > 200) blocks.pop();
  if (r === null) { stats.blocks++; log(`BLOCK ${hash} height ${job.height} accepted by the node, coinbase ${coinbase}, commitment ${block.commitment.slice(0, 16)}…`); await refresh(true); }
  else log(`BLOCK ${hash} refused by the node: ${r}`);
}
const stratum = new StratumServer({ dialect: PROFILE.dialect, rawLog: !!args['raw-log'], idleSeconds: Number(args['idle-seconds'] ?? 1800), difficulty: DIFF, vardiff: VARDIFF, log, maxClients: Number(args['max-clients'] ?? 1024),
  // a username that is a payable address makes the client its own identity, paid there (SPEC 7)
  onAuthorize: async (c, user) => { const addr = user.split('.')[0].trim(); let id = addr ? identityForAddress(addr, c.minerDiff) : null;
    if (!id && meantAsAddress(addr)) throw new Error(`not a payout address on ${NETWORK}: ${addr.slice(0, 100)}`);
    // a miner of the gateway's own that states a minimum: an identity for it too, paid where the gateway is
    if (!id && c.minerDiff > FLOOR && pool.url && !DESCRIPTOR) id = identityForAddress(payAddrs[0], c.minerDiff);
    c.identity = id ?? undefined;
    // a miner the pool meets for the first time gets its assignment milliseconds later: wait for it, or its first
    // job is replaced the moment it is sent
    for (const until = Date.now() + 1000; pool.connected && !assignments.has(masterOf(c)) && Date.now() < until;) await new Promise((r) => setTimeout(r, 10));
    applyAssignment(c); },
  onStart: (c) => applyAssignment(c), startWait: Number(args['start-wait'] ?? 3) * 1000, repeatJob: args['repeat-job'] === 'off' ? [] : [2000, 6000],
  assigned: (c) => pool.connected && assignments.has(masterOf(c)),
  // the miner page's identity flow (xlogin): which worker this gateway derives for a master, then the signed descriptor and delegation
  onMethod: async (c, method, params) => {
    if (method === 'mining.datstr_worker') {
      const master = String(params[0] ?? '').toLowerCase(); if (!/^[0-9a-f]{64}$/.test(master)) throw new Error('master pubkey needed');
      const address = params[1] ? String(params[1]).trim() : null; const payout = address ? script.addressToScript(address, k.params) : null;
      if (address && !payout) throw new Error(`not an address for ${NETWORK}: ${address}`);
      return { ...consentForMaster({ hash, gatewayKey: KEY, chain: NETWORK, master }), chain: NETWORK, payout };
    }
    if (method === 'mining.datstr_identity') { const id = identityForDelegation(params[0], params[1]); c.identity = id; stratum.renotify(c, true); applyAssignment(c); return { master: id.master, worker: id.pubkey, payout: id.payout }; }
    return undefined;
  },
  onShare: async ({ job, work, fields, user, client, diff, target }) => {
  const v = job.variant(client, work), id = v.identity;
  const sol = PROFILE.solve(v, fields, job); // the block this submit would make, and the hash it is judged by
  const header = sol.header, d = { blockHash: sol.blockHash };
  const powBytes = sol.powBytes, hashBytes = hexToBytes(sol.blockHash);
  const cs = cstat(client);
  if (!meets(powBytes, target)) { stats.rejected++; cs.rejected++; cs.rejectedDiff += diff; stats.rejectedDiff += diff;
    if (cs.rejected <= 3 || cs.rejected % 1000 === 0) log(`reject: low difficulty from ${client.remote} (${client.agent ?? ''}) job ${job.id} diff ${diff}: hash ${sol.blockHash.slice(0, 20)}… (${cs.rejected} for this client)`);
    return { ok: false, code: 23, reason: 'low difficulty' }; }
  if (seen.has(d.blockHash)) { stats.rejected++; cs.rejected++; cs.rejectedDiff += diff; stats.rejectedDiff += diff; return { ok: false, code: 22, reason: 'duplicate' }; }
  seen.add(d.blockHash); if (seen.size > 200000) seen.delete(seen.values().next().value); // the set is emptied on a new tip; a chain stuck at a boundary would otherwise grow it forever
  stats.shares++; stats.diff += diff; cs.shares++; cs.diff += diff; cs.lastShare = Date.now(); recent.push([Date.now(), diff]); cs.recent.push([Date.now(), diff]);
  const isBlock = meets(hashBytes, job.networkTarget);
  const stale = job.prev !== current?.prev;
  const blockHex = isBlock ? k.codec.encodeHex('Block', { header, transactions: sol.transactions }) : null;
  // pooled work is judged at the pool's assignment for this master, whatever the local difficulty:
  // a hash above that target is a local receipt only; a solo share carries the local target and weighs nothing
  const a = v.assignment;
  // At most 150 *forwarded* shares a second per identity. The budget must only be spent on
  // shares that would actually be sent: counting local receipts here let a miner's own hashes
  // eat the allowance and silently drop its creditable shares, under-crediting a fast rig.
  const bucket = (id.forward ??= { t: Date.now(), n: 0 }); const nowMs = Date.now(); if (nowMs - bucket.t >= 1000) { bucket.t = nowMs; bucket.n = 0; }
  const creditable = job.splitId === 'solo' || (a && meets(powBytes, a.targetBytes));
  const throttled = creditable && ++bucket.n > 150;
  const forward = creditable && !throttled;
  if (forward) { const ev = signEvent(id.key, { kind: 23400, tags: [['chain', NETWORK], ['h', String(job.height)], ['split', job.splitId]], content: {
    chain: NETWORK, height: job.height, header: k.codec.encodeHex('BlockHeader', header), coinbase: k.codec.encodeHex('Transaction', sol.coinbase), branches: v.branches,
    target: a ? a.target : bytesToHex(target), ...(a ? { assignment: a.id } : {}), split: job.splitId, parents: [], job: job.id, ...(blockHex && job.height <= STOP ? { block: blockHex } : {}),
  } }); sentBy.set(ev.id, id.master); if (sentBy.size > 20000) sentBy.delete(sentBy.keys().next().value); poolSend({ type: 'share', event: ev }); }
  else { cs.local = (cs.local ?? 0) + 1; stats.local = (stats.local ?? 0) + 1; }
  log(`share ${d.blockHash.slice(0, 20)}… job ${job.id} h${job.height} diff ${diff} ${user}${id.mode === 'gateway' ? '' : ` (${id.mode} master ${id.master.slice(0, 8)}…)`}${isBlock ? ' BLOCK' : ''}${stale ? ' (stale job)' : ''}${job.splitId === 'solo' ? '' : ' split ' + job.splitId.slice(0, 8)}${forward ? '' : throttled ? ' (local: throttled)' : a ? ' (local: above the assignment target)' : ' (local: no assignment yet)'}`);
  if (isBlock && job.height > STOP) { log(`BLOCK ${d.blockHash} at height ${job.height} NOT submitted: above --stop-height ${STOP}`); return { ok: true }; }
  if (isBlock && (stale || job.height <= solvedHeight)) { if (skipNoted !== job.height) { skipNoted = job.height; log(`BLOCK ${d.blockHash} height ${job.height} not submitted: ${stale ? 'stale job' : 'height already solved'} (further ones for this height are dropped quietly)`); } return { ok: true }; }
  if (isBlock) {
    submitQueue = submitQueue.then(() => submitBlock({ job, hex: blockHex, hash: d.blockHash, user, master: id.master, coinbase: sol.cbTxid, block: v.block })).catch((e) => log(`BLOCK ${d.blockHash}: ${e.message}`));
  }
  return { ok: true };
} });

let tipInfo = null; // the block the current job builds on: height, hash, time
const MIN_DIFF_WINDOW = /testnet4/.test(NETWORK) ? 1200 : null; // testnet4: a min-difficulty block is allowed 20 minutes after the tip
let holding = null; // why no work is being served, logged once per reason
let minBitsNoted = false;
let prevHdr = null; // the tip the template builds on, for --window
let awaiting = null; const SPLIT_WAIT = Number(args['split-wait'] ?? 3) * 1000;
function hold(reason) { if (holding !== reason) { holding = reason; log(`holding: ${reason}`); } stratum.pause(true); }

// the node must be on this gateway's chain: asked once, as soon as the node answers
let chainChecked = !k.params.genesisHash;
async function checkChain() {
  const genesis = await rpc('getblockhash', 0);
  if (genesis !== k.params.genesisHash) { log(`the node at ${rpc.url} is on another chain than ${NETWORK}: its genesis is ${genesis}, not ${k.params.genesisHash}`); process.exit(1); }
  chainChecked = true;
}

async function refresh(force) {
  if (!chainChecked) try { await checkChain(); } catch (e) { return log(`waiting for the node: ${e.message}`); }
  let t; try { t = await rpc('getblocktemplate', { rules: RULES }); } catch (e) { log(`getblocktemplate: ${e.message}`); return; }
  if (t.height > STOP) return hold(`height ${t.height} is above --stop-height ${STOP}`);
  if (WINDOW != null && MIN_DIFF_WINDOW && t.bits.toLowerCase() === '1d00ffff') {
    if (prevHdr?.hash !== t.previousblockhash) { try { const h = await rpc('getblockheader', t.previousblockhash); prevHdr = { height: h.height, hash: h.hash, time: h.time }; } catch { prevHdr = null; } }
    const opensAt = prevHdr ? prevHdr.time + WINDOW + 1 : 0;
    if (Math.floor(Date.now() / 1000) < opensAt) return hold(`--window ${WINDOW}: minimum-difficulty job for h${t.height} held until ${new Date(opensAt * 1000).toISOString().slice(11, 19)} UTC`);
  }
  // --min-bits used to hold work outside a chain's minimum-difficulty window. Miners never idle: they
  // kept hashing the last job, whose shares were stale the moment the tip moved. Serving the current
  // tip at whatever difficulty it has costs the same CPU and every share is proof of work on the
  // real tip, so the flag is now informational only.
  // --min-bits: outside the chain's minimum-difficulty window, CPU-class miners (one share per
  // job, no chance at the real block) are given no job and go idle; everything else is served.
  if (MIN_BITS) {
    const hold = t.bits.toLowerCase() !== MIN_BITS;
    if (hold !== !!stratum.holdCpu) log(hold ? `--min-bits ${MIN_BITS}: bits ${t.bits}, CPU miners held until the minimum-difficulty window` : `--min-bits ${MIN_BITS}: window open, CPU miners served`);
    stratum.holdCpu = hold;
  }
  // joined to a coordinator but no split for this height yet: give it a moment before going solo
  if (pool.connected && !pool.splits.get(t.height)) {
    if (awaiting?.height !== t.height) awaiting = { height: t.height, since: Date.now() };
    if (Date.now() - awaiting.since < SPLIT_WAIT) return hold(`waiting for the coordinator's split for h${t.height}`);
  }
  holding = null; stratum.pause(false);
  const tip = t.previousblockhash !== current?.prev;
  const bits = current && t.bits !== current.bits;
  const txs = current && t.transactions.length !== current.template.transactions.length;
  const old = current && Date.now() - current.made > REFRESH;
  if (!force && current && !tip && !bits && !txs && !old) return;
  if (tip) { seen = new Set(); try { const h = await rpc('getblockheader', t.previousblockhash); tipInfo = { height: h.height, hash: h.hash, time: h.time }; } catch { tipInfo = null; } }
  current = makeJob(t);
  stratum.publish(current, tip); stratum.retire(64) /* a miner with work in flight must not be refused 'job not found': every difficulty change mints a new job id, and a marketplace counts each refusal as a reject */;
  log(`job ${current.id} h${t.height} prev ${t.previousblockhash.slice(0, 16)}… bits ${t.bits} txs ${t.transactions.length} value ${t.coinbasevalue} ${current.splitId === 'solo' ? 'solo' : 'split ' + current.splitId.slice(0, 8) + ' (' + current.block.nSplit + ' outputs)'}${tip ? ' (new tip)' : bits ? ' (bits changed)' : txs ? ' (mempool)' : ' (refresh)'}`);
}

function snapshot() {
  const now = Date.now();
  const hashrate = rateOf(recent, now);
  const j = current;
  const weight = j ? k.blocks.blockWeight({ header: j.block.header, transactions: j.block.transactions }) : 0;
  const status = holding ? 'Holding' : j ? 'Serving work' : 'No job';
  return {
    version: VERSION, network: NETWORK, node: rpc.url, uptime_seconds: Math.floor((now - started) / 1000), status, holding, worker: WORKER, master: MASTER, delegated: !!DESCRIPTOR,
    identities: [...identities.values()].map((i) => ({ mode: i.mode, master: i.master, worker: i.pubkey, address: i.address })),
    pool: pool.url ? { url: pool.url, connected: pool.connected, pubkey: pool.pubkey, acked: pool.acked, refused: pool.refused, last: pool.lastAck, split: j?.splitId ?? null } : null,
    difficulty: DIFF, stop_height: STOP < Infinity ? STOP : null, min_bits: MIN_BITS, pay: payAddrs,
    work_update_seconds: REFRESH / 1000, poll_seconds: POLL / 1000, node_warnings: nodeWarnings,
    stratum: { listening: true, connections: stratum.clients.size, subscriptions: [...stratum.clients].filter((c) => c.subscribed).length, hashrate, cpu_held: [...stratum.clients].filter((c) => c.held).length },
    tip: tipInfo && { ...tipInfo, window_opens_at: MIN_DIFF_WINDOW ? tipInfo.time + (WINDOW ?? MIN_DIFF_WINDOW) + 1 : null, window: WINDOW ?? MIN_DIFF_WINDOW, window_open: j ? j.bits.toLowerCase() === '1d00ffff' : false, network_difficulty: j ? difficultyOfTarget(j.networkTarget) : null },
    shares_accepted: { count: stats.shares, diff: stats.diff }, shares_rejected: { count: stats.rejected, diff: stats.rejectedDiff }, blocks_found: stats.blocks, vardiff: VARDIFF,
    hashrate: { history, interval_seconds: 60 },
    job: j && {
      job_id: j.id, height: j.height, previous_block: j.prev, bits: j.bits, txn_count: j.template.transactions.length, value_sats: j.template.coinbasevalue,
      txn_total_weight: weight, weightlimit: j.template.weightlimit, created_seconds_ago: Math.floor((now - j.made) / 1000), difficulty: DIFF,
      coinbase_outputs: j.block.nSplit, payout: j.splitId === 'solo' ? 'gateway address' : 'pool split', commitment: j.block.commitment, split: j.splitId,
    },
    coinbaser: j ? j.block.coinbase.outputs.slice(0, j.block.nSplit).map((o, i) => ({ value_sats: o.value, address: scriptToAddress(o.scriptPubKey, k.params.bech32Hrp) ?? o.scriptPubKey, remainder: i === 0 && j.block.nSplit > 1 })) : [],
    clients: [...stratum.clients].map((c) => { const cs = cstat(c); return {
      remote: c.remote, username: c.user, useragent: c.agent ?? '', subscribed: c.subscribed, difficulty: c.diff, fixed: c.fixedDiff, stuck: !!c.stuck, not_found: c.notFound ?? 0, hashrate: rateOf(cs.recent, now),
      identity: c.identity ? { mode: c.identity.mode, master: c.identity.master, worker: c.identity.pubkey, address: c.identity.address } : { mode: 'gateway', master: MASTER, worker: WORKER, address: payAddrs[0] },
      accepted_count: cs.shares, accepted_diff: cs.diff, rejected_count: cs.rejected, rejected_diff: cs.rejectedDiff,
      last_accepted_seconds: cs.lastShare ? Math.floor((now - cs.lastShare) / 1000) : null, connected_seconds: Math.floor((now - cs.since) / 1000),
    }; }),
    blocks,
  };
}
setInterval(() => { history.push([Math.floor(Date.now() / 1000), rateOf(recent, Date.now())]); if (history.length > 1440) history.shift(); }, 60000);
setInterval(async () => { try { const m = await rpc('getmininginfo'); nodeWarnings = Array.isArray(m.warnings) ? m.warnings : m.warnings ? [m.warnings] : []; } catch (e) { nodeWarnings = [`node unreachable: ${e.message}`]; } }, 60000);
if (args.api !== 'false') {
  const apiPort = Number(args.api ?? 3334);
  const file = async (rel) => readFile(new URL(rel, import.meta.url), 'utf8');
  const server = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    const cors = { 'access-control-allow-origin': '*' };
    if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'access-control-allow-headers': 'range', 'access-control-allow-methods': 'GET, HEAD, OPTIONS' }); return res.end(); }
    if (path === '/stats.json') { res.writeHead(200, { 'content-type': 'application/json', ...cors }); return res.end(JSON.stringify(snapshot())); }
    // this gateway's own worker key consenting to a delegation from a master (SPEC 4), for delegate.mjs where the master key lives
    if (/^\/consent\/[0-9a-f]{64}$/i.test(path)) { res.writeHead(200, { 'content-type': 'application/json', ...cors }); return res.end(JSON.stringify({ chain: NETWORK, master: path.slice(9).toLowerCase(), worker: WORKER, consent: signConsent(KEY, path.slice(9).toLowerCase()) })); }
    if (path === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(await file('./status.html')); }
    if (path === '/miner') {
      // the page's own URL for its Open Graph tags: the host and prefix it was reached through (haproxy passes X-Forwarded-Proto; a prefix comes through X-Forwarded-Prefix or is unknown)
      const proto = req.headers['x-forwarded-proto'] ?? 'http', host = req.headers['x-forwarded-host'] ?? req.headers.host ?? '127.0.0.1', prefix = req.headers['x-forwarded-prefix'] ?? (args['public-prefix'] ?? '');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end((await file('./miner.html')).replace('{{URL}}', `${proto}://${host}${prefix}/miner`));
    }
    if (path === '/miner-core.mjs') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', ...cors }); return res.end(await file('./miner-core.mjs')); }
    if (path === '/miner-mine.wasm') { res.writeHead(200, { 'content-type': 'application/wasm', ...cors }); return res.end(await readFile(new URL('./miner-mine.wasm', import.meta.url))); }
    // large files this gateway offers (UTXO snapshots for the chain), with Range requests for webseeds: --files <dir>
    if (path.startsWith('/snapshots/') && args.files) {
      const name = path.slice(11); if (!/^[A-Za-z0-9._-]+$/.test(name)) { res.writeHead(404, cors); return res.end('not found'); }
      const fp = `${args.files.replace(/^~/, homedir())}/${name}`;
      let st; try { st = (await import('node:fs/promises')).stat(fp); st = await st; } catch { res.writeHead(404, cors); return res.end('not found'); }
      const type = name.endsWith('.json') ? 'application/json' : name.endsWith('.torrent') ? 'application/x-bittorrent' : 'application/octet-stream';
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
      let start = 0, end = st.size - 1;
      if (range) { if (range[1]) start = Number(range[1]); if (range[2]) end = Number(range[2]); if (!range[1] && range[2]) { start = st.size - Number(range[2]); end = st.size - 1; } if (start > end || end >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}`, ...cors }); return res.end(); } }
      res.writeHead(range ? 206 : 200, { 'content-type': type, 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(range ? { 'content-range': `bytes ${start}-${end}/${st.size}` } : {}), 'access-control-allow-headers': 'range', 'access-control-expose-headers': 'content-range, content-length, accept-ranges', ...cors });
      if (req.method === 'HEAD') return res.end();
      const { createReadStream } = await import('node:fs'); return createReadStream(fp, { start, end }).pipe(res);
    }
    // the coordinator's documents, proxied so a page served from this gateway (a phone, a friend) can read them without reaching the coordinator's host
    if (path.startsWith('/pool/') && pool.url) {
      const base = pool.url.replace(/^ws/, 'http').replace(/\/ws$/, '');
      try { const r = await fetch(base + path.slice(5), { headers: { accept: 'application/json' } }); res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json', ...cors }); return res.end(Buffer.from(await r.arrayBuffer())); }
      catch (e) { res.writeHead(502, cors); return res.end('coordinator unreachable'); }
    }
    res.writeHead(404, cors); res.end('not found');
  });
  // stratum over WebSocket at /stratum, for the browser miner: the same server, each socket wrapped to look like a TCP one
  attachWsServer(server, (client, req) => {
    if (req.url.split('?')[0] !== '/stratum') return client.close();
    const listeners = {};
    const sock = { remoteAddress: req.socket.remoteAddress, remotePort: req.socket.remotePort, destroyed: false, setNoDelay() {}, setKeepAlive() {} /* the WebSocket layer keeps itself alive */,
      on(ev, cb) { (listeners[ev] ??= []).push(cb); return sock; },
      write(s) { if (!sock.destroyed) client.send(new TextEncoder().encode(s)); },
      destroy() { if (!sock.destroyed) { sock.destroyed = true; try { client.close(); } catch {} } } };
    client.onMessage((payload) => { for (const cb of listeners.data ?? []) cb(new TextDecoder().decode(payload)); });
    client.onClose(() => { sock.destroyed = true; for (const cb of listeners.close ?? []) cb(); });
    stratum.accept(sock);
  });
  server.listen(apiPort, args['api-host'] ?? '127.0.0.1', () => log(`status page at http://127.0.0.1:${apiPort}/, browser miner at /miner, stratum over WebSocket at /stratum`));
}

const port = await stratum.listen(Number(args.port ?? 3333));
log(`datstr gateway on ${NETWORK}: stratum :${port} diff ${DIFF} paying ${payAddrs.join(', ')} via ${rpc.url}${STOP < Infinity ? ` stop-height ${STOP}` : ''}${MIN_BITS ? ` min-bits ${MIN_BITS}` : ''}`);
await refresh(true);
setInterval(() => refresh(false), POLL);
setInterval(() => log(`stats: shares ${stats.shares} rejected ${stats.rejected} blocks ${stats.blocks} clients ${stratum.clients.size}`), 60000);
