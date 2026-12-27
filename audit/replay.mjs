#!/usr/bin/env node
// Replay a coordinator's ledger snapshot from its shares (SPEC 13 step 3): read the pool
// descriptor, the masters, the credited shares up to the snapshot's sequence, recompute the
// window and the split with the same pure functions, and compare byte for byte. Also checks
// the signature of every share in the window.
//
//   node audit/replay.mjs --data <coordinator data dir> --height <h>
//   node audit/replay.mjs --url http://127.0.0.1:3400 --height <h>
import { readFile } from 'node:fs/promises';
import { computeSplit, windowOf, difficultyOf, payoutAt } from '../gateway/lib/split.mjs';
import { shareCommitment } from '../gateway/lib/block.mjs';
import { verifyEvent, verifyConsent, content as contentOf } from '../gateway/lib/nostr.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((a, i, all) => a.startsWith('--') ? [a.slice(2), all[i + 1] === undefined || all[i + 1].startsWith('--') ? true : all[i + 1]] : []).filter(Boolean));
const get = async (p) => args.url ? (await fetch(`${args.url.replace(/\/$/, '')}/${p}`)).text() : readFile(`${args.data}/${p}`, 'utf8');
const lines = (t) => t.split('\n').filter(Boolean).map((l) => JSON.parse(l));
const H = Number(args.height);
const pool = JSON.parse(await get('pool.json')); const params = JSON.parse(pool.content);
const masters = lines(await get('masters.jsonl')).filter((m) => verifyEvent(m.descriptor));
let delegations = new Map(); try { delegations = new Map(lines(await get('delegations.jsonl')).filter((d) => verifyEvent(d.delegation) && verifyConsent(d.delegation)).map((d) => [d.worker, d])); } catch {}
const signerOk = (ev, s) => ev.pubkey === s.master || delegations.get(ev.pubkey)?.master === s.master;
// SPEC 8.4: a share's weight is the difficulty of the assignment it names, issued to its master and in force at its height
const assignments = new Map();
try { for (const a of lines(await get('assignments.jsonl'))) assignments.set(a.id, a); } catch {}
const assignmentOk = (ev, c, s) => {
  const a = assignments.get(c.assignment ?? ''); if (!a || a.master !== s.master || a.from > s.height) return false;
  return (c.target ?? '').toLowerCase() === a.target && Math.abs(difficultyOf(a.target) - s.weight) < 1e-9;
};
const shares = lines(await get('shares.jsonl'));
const snap = JSON.parse(await get(`snapshots/${H}.json`));
const upTo = shares.slice(0, snap.sharesUpTo);
const win = windowOf(upTo, snap.need, { maxAge: snap.maxAge ?? 0, now: snap.at ?? null }); // 9.1: the window as the snapshot saw it
const r = computeSplit(win.shares, snap.tipValue, params, snap.owedBefore ?? {});
const outputs = r.outputs.map((o) => [o.script ?? payoutAt(masters, o.master, params.chain, snap.at), o.value]).filter(([s]) => s);
const same = JSON.stringify(outputs) === JSON.stringify(snap.outputs) && win.weight === snap.window.weight && JSON.stringify(win.shares.map((s) => s.id)) === JSON.stringify(snap.window.shares);
// SPEC 6.1: the coinbase's last output names the worker and the assignment. Ledgers from before the assignment was
// bound start with shares that name the worker alone; they are counted, and none may follow one that is bound.
const { hash } = await import('../gateway/lib/engine.mjs').then(async ({ SCHEMA }) => ({ hash: await import(`${SCHEMA}/codec/hash.js`) }));
const ZERO = '00'.repeat(32), lastOutput = (coinbase, data) => { const out = '0'.repeat(16) + '226a20' + data, i = coinbase.lastIndexOf(out); return i > 0 && /^(0120(00){32})?[0-9a-f]{8}$/.test(coinbase.slice(i + out.length)); };
const older = (worker) => hash.bytesToHex(hash.taggedHash('datstr/share', hash.hexToBytes(worker + ZERO)));
let bound = 0, unbound = 0, loose = 0;
const checkBound = (ev, c) => { const cb = String(c.coinbase).toLowerCase(); if (/^[0-9a-f]{64}$/.test(c.assignment ?? '') && lastOutput(cb, shareCommitment(hash, ev.pubkey, c.assignment))) bound++; else if (!bound && lastOutput(cb, older(ev.pubkey))) unbound++; else loose++; };
let sigs = 0, bad = 0, assigned = 0, unassigned = 0;
for (const s of win.shares) { try { const ev = JSON.parse(await get(`shares/${s.id}.json`)); const c = contentOf(ev); if (verifyEvent(ev) && signerOk(ev, s) && c?.height === s.height) sigs++; else bad++; if (c) checkBound(ev, c); else loose++; if (c && assignmentOk(ev, c, s)) assigned++; else unassigned++; } catch { bad++; unassigned++; loose++; } }
console.log(`snapshot h${H} from ${pool.pubkey.slice(0, 16)}…: ${snap.sharesUpTo} shares credited, window ${win.shares.length} shares weight ${win.weight} (need ${snap.need})`);
console.log(`  replayed outputs: ${outputs.map(([s, v]) => s.slice(0, 12) + '… ' + v).join(', ')}`);
console.log(`  snapshot outputs: ${snap.outputs.map(([s, v]) => s.slice(0, 12) + '… ' + v).join(', ')}`);
console.log(`  share signatures: ${sigs} good, ${bad} bad`);
console.log(`  weights from assignments: ${assigned} good, ${unassigned} bad`);
console.log(`  assignments bound into the work: ${bound} yes, ${unbound} from before it was required, ${loose} bad`);
console.log(same && bad === 0 && unassigned === 0 && loose === 0 ? 'MATCH: the replay reproduces the snapshot byte for byte' : 'DIFFER');
process.exitCode = same && bad === 0 && unassigned === 0 && loose === 0 ? 0 : 1;
