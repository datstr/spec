// Stratum v1 server. What the miner is told and what it sends back is the dialect's business
// (lib/dialect-*.mjs, chosen by the chain's work profile in lib/work.mjs): the Sia dialect for
// BLAKE2b v2-header hardware and ratum's sia-test-miner, the ordinary btc dialect for SHA256d
// ASICs. Connections, difficulty, vardiff and the job book are the same for both.
import net from 'node:net';
import { targetForDifficulty } from './lib/target.mjs';
import { siaDialect } from './lib/dialect-sia.mjs';

// Difficulty per connection: every miner starts at `difficulty`, then vardiff moves it so a
// share arrives about every `targetSeconds`, within [min, max]. A miner can pin its own with
// `d=<n>` in the password or after a comma in the username, or ask with
// mining.suggest_difficulty. The difficulty a share is judged at is the one its job was sent
// at: a change re-sends the current job under a new id, so ids pin difficulties.
// three significant digits, rounded down: a hair above the assignment, or above what a block takes, is work lost
const floor3 = (d) => { const r = Number(d.toPrecision(3)); return r > d * (1 + 1e-9) ? Number((r - 10 ** (Math.floor(Math.log10(d)) - 2)).toPrecision(3)) : r; };

const STUCK = 20; // submits in a row for unknown jobs

export class StratumServer {
  constructor({ onShare, onAuthorize = null, onMethod = null, onStart = null, assigned = null, difficulty = 1, vardiff = null, log = console.log, maxClients = 1024, maxLineBytes = 16384, maxPerAddress = 64, idleSeconds = 1800, rawLog = false, startWait = 3000, repeatJob = [2000, 6000], dialect = siaDialect }) {
    this.dialect = dialect;
    this.onShare = onShare; this.onAuthorize = onAuthorize; this.onMethod = onMethod; this.onStart = onStart; this.assigned = assigned; this.difficulty = difficulty; this.log = (m) => log(String(m).replace(/[\x00-\x1f\x7f-\x9f]/g, '?')); // names and job ids in it are the miner's own words
    this.maxClients = maxClients; this.maxLineBytes = maxLineBytes; this.maxPerAddress = maxPerAddress; this.refused = 0;
    // a rig spreads its hash over several sockets, so any one of them can be legitimately quiet for
    // minutes. Only a much longer silence means a dead peer behind a proxy.
    this.idleSeconds = idleSeconds; this.startWait = startWait; this.repeatJob = repeatJob; this.rawLog = rawLog;
    this.vardiff = vardiff && { targetSeconds: 10, min: 0.0001, max: 1e6, window: 60, ...vardiff };
    this.clients = new Set(); this.job = null; this.jobs = new Map(); this.sid = 0; this.clone = 0;
    this.server = net.createServer((sock) => this.accept(sock));
    if (this.vardiff) this.timer = setInterval(() => { for (const c of this.clients) if (c.subscribed) this.safely(c, () => this.retarget(c)); }, 5000);
    // a subscribed client that has sent nothing for idleSeconds is hung or behind a dead proxy: hang up so it reconnects
    this.idleTimer = setInterval(() => { const now = Date.now(), ms = (this.idleSeconds ?? 1800) * 1000;
      for (const c of this.clients) if (c.subscribed && now - (c.lastSeen ?? now) > ms) { this.log(`stratum: ${c.remote} dropped: silent for ${Math.round((now - c.lastSeen) / 1000)} s`); try { c.sock.destroy(); } catch {} } }, 15000);
  }
  oneSharePerJob(c) { return this.dialect.oneSharePerJob(c.agent); }
  // A CPU miner cannot solve a real-difficulty block and, mining one share per job, sits idle
  // with no job in hand. While holdCpu is set (the chain is outside its minimum-difficulty
  // window) such clients get no job at all and go quiet; an ASIC, which can solve the real
  // block and which a marketplace counts as offline if starved, is never held.
  heldCpu(c) { return this.holdCpu && this.oneSharePerJob(c); }
  // The same job for one client under a new id that leads it to new work (the dialect says how). Kept with the client:
  // others logging in must not push a job somebody is still mining out of the list.
  cloneJob(c, job) { const j = this.dialect.clone(job, ++this.clone); c.clones.set(j.id, j); if (c.clones.size > 64) c.clones.delete(c.clones.keys().next().value); return j; }
  // one client's trouble is that client's alone: the others still get their work
  safely(c, f) { try { f(); } catch (e) { this.log(`stratum: ${c.remote} dropped: ${e.message}`); c.sock.destroy(); } }
  targetFor(d) { this.targets ??= new Map(); if (!this.targets.has(d)) { if (this.targets.size > 64) this.targets.clear(); this.targets.set(d, targetForDifficulty(d)); } return this.targets.get(d); }
  listen(port, host = '0.0.0.0') { return new Promise((res) => this.server.listen(port, host, () => res(this.server.address().port))); }
  close() { clearInterval(this.timer); for (const c of this.clients) c.sock.destroy(); this.server.close(); }

  // A job: what every connection is told to mine. Kept by id for submits that arrive after
  // a newer one; the caller decides how many to keep alive by calling retire().
  publish(job, clean) {
    this.job = job; this.jobs.set(job.id, job);
    for (const c of this.clients) if (c.subscribed) this.safely(c, () => this.notify(c, job, clean));
  }
  retire(keep = 64) { const ids = [...this.jobs.keys()]; while (ids.length > keep) this.jobs.delete(ids.shift()); }

  accept(sock) {
    const addr = sock.remoteAddress ?? '';
    const same = [...this.clients].filter((x) => x.sock.remoteAddress === addr).length;
    if (this.clients.size >= this.maxClients || same >= this.maxPerAddress) { this.refused++; this.log(`stratum: ${addr} refused: ${this.clients.size >= this.maxClients ? 'max clients' : 'max per address'}`); return sock.destroy(); }
    const c = { sock, buf: '', subscribed: false, user: null, en1: null, remote: `${sock.remoteAddress}:${sock.remotePort}`, diff: this.difficulty, fixedDiff: null, clones: new Map(), jobDiff: new Map(), jobWork: new Map(), work: null, since: Date.now(), sharesSince: 0, lastRetarget: Date.now() };
    this.clients.add(c);
    sock.setNoDelay?.(true); sock.setKeepAlive?.(true, 30000); // a dead peer behind a proxy must not look alive forever; a socket wrapped over WebSocket may lack these
    c.lastSeen = Date.now();
    sock.on('data', (d) => {
      c.lastSeen = Date.now();
      c.buf += d;
      // split into lines first: an ASIC's burst of submits can be many lines in one read; only an unterminated line has a size cap
      let i; while ((i = c.buf.indexOf('\n')) >= 0) { const line = c.buf.slice(0, i); c.buf = c.buf.slice(i + 1); if (this.rawLog) this.log(`RAW IN  ${c.remote}: ${line.slice(0, 300)}`); if (line.length > this.maxLineBytes) { this.log(`stratum: ${c.remote} dropped: line over ${this.maxLineBytes} bytes`); return sock.destroy(); } if (line.trim()) this.handle(c, line); }
      // some firmware (Ibelink S3 cgminer 6.0.40 via MRR's proxy, 2026-10-20) sends a message with no newline and
      // waits ~16 s for the reply: if what remains is one complete JSON object, take it as a line
      const rest = c.buf.trim(); if (rest.startsWith('{') && rest.endsWith('}')) { try { JSON.parse(rest); c.buf = ''; if (this.rawLog) this.log(`RAW IN  ${c.remote} (no newline): ${rest.slice(0, 300)}`); this.handle(c, rest); } catch {} }
      if (c.buf.length > this.maxLineBytes) { this.log(`stratum: ${c.remote} dropped: line over ${this.maxLineBytes} bytes`); return sock.destroy(); }
    });
    sock.on('error', () => {}); sock.on('close', () => { clearTimeout(c.startTimer); this.clients.delete(c); this.log(`stratum: ${c.remote} closed${c.said && c.user == null ? ` without authorizing; it said${c.said}` : ''}`); });
    this.log(`stratum: ${c.remote} connected`);
  }
  send(c, obj) { if (this.rawLog) this.log(`RAW OUT ${c.remote}: ${JSON.stringify(obj).slice(0, 300)}`); if (!c.sock.destroyed) c.sock.write(JSON.stringify(obj) + '\n'); }
  reply(c, id, result) { this.send(c, { id, result, error: null }); }
  refuse(c, id, code, msg) { this.send(c, { id, result: null, error: [code, msg, null] }); }

  // The first difficulty and job a connection gets, once it is known who it is: after authorize, or after a short
  // wait for a miner that never sends one. Said earlier they would be the gateway's defaults, and some rented rigs
  // leave a pool for good over a difficulty below their minimum, or over a job whose coinbase is replaced at once.
  start(c) {
    if (c.started || c.refused || c.sock.destroyed) return; clearTimeout(c.startTimer);
    this.onStart?.(c); this.pin(c); c.started = true; // settled first, said after
    this.setDifficulty(c); this.renotify(c, true); // work of its own: a rig back on its old extranonce would repeat what it did
  }
  // A miner may ask to resume an extranonce1 it had (a marketplace proxy keeps its rig on it): it gets it when no
  // other connection holds it. A new one is never one that is held.
  sidFor(c, wanted) {
    const held = (sid) => [...this.clients].some((o) => o !== c && o.sid === sid);
    const ask = this.dialect.sidOf?.(wanted); if (ask && !held(ask)) return (c.sid = ask);
    if (c.sid) return c.sid; // subscribing again changes nothing
    do this.sid = (this.sid + 1) >>> 0; while (!this.sid || held(this.sid)); return (c.sid = this.sid);
  }

  // A job may differ per client (its coinbase commits to the client's identity): job.variant(c) says how.
  notify(c, job, clean) {
    if (!c.started) return;
    if (this.heldCpu(c)) { c.held = true; return; }
    c.held = false; c.notified = (c.notified ?? 0) + 1; c.jobDiff.set(job.id, c.diff); if (c.jobDiff.size > 128) { const old = c.jobDiff.keys().next().value; c.jobDiff.delete(old); c.jobWork.delete(old); } // must outlast the retained jobs, or an old job's share is judged at the wrong difficulty
    const v = job.variant ? job.variant(c) : job; c.work = v.key ?? null; c.jobWork.set(job.id, c.work);
    this.send(c, { id: null, method: 'mining.notify', params: this.dialect.notify(job, v, clean) });
  }
  // The current job again for one client, under a new id: after its identity changed, its coinbase did too.
  renotify(c, clean = true) { if (this.job && c.started) this.notify(c, this.cloneJob(c, this.job), clean); }
  setDifficulty(c) { if (c.started) this.send(c, { id: null, method: 'mining.set_difficulty', params: [c.diff] }); }
  // never above the network difficulty of the current job: a connection that hard would not submit the hash that is a block
  clamp(d) { const v = this.vardiff ?? { min: 1e-6, max: 1e9 }; return Math.max(v.min, Math.min(this.job?.netDiff ?? Infinity, v.max, Number(d) || this.difficulty)); } // the floor wins over the network cap: on regtest a block takes next to nothing
  // A new difficulty takes effect through a re-sent job under a fresh id, so shares for the old id are still judged at the old difficulty.
  setDiff(c, d, why) {
    d = floor3(d); if (d === c.diff) return;
    const from = c.diff; c.diff = d; this.setDifficulty(c);
    // clean: the miner must abandon work on jobs issued at the old target, or it keeps mining them
    // and every such share is judged at the old difficulty. cloneJob leads it to new work, so it is not deduped.
    this.renotify(c, true);
    this.log(`stratum: ${c.remote} difficulty ${from} → ${d} (${why})`);
    c.sharesSince = 0; c.lastRetarget = Date.now();
  }
  // While the gateway serves no work (holding), the clock stops: no shares are expected.
  pause(on) { if (on === this.paused) return; this.paused = on; const now = Date.now(); for (const c of this.clients) { c.lastRetarget = now; c.sharesSince = 0; } }
  // an ASIC on a CPU-sized target submits thousands of shares a second: raise it at once, above any assignment
  floodGuard(c) {
    const now = Date.now(); c.flood ??= { t: now, n: 0, until: 0 };
    if (now - c.flood.t >= 1000) { c.flood.t = now; c.flood.n = 0; }
    if (++c.flood.n > 300 && now >= c.flood.until) { c.flood.n = 0; c.flood.until = now + 10_000; this.setDiff(c, this.clamp(c.diff * 16), 'flood: over 300 shares a second'); } // then let the backlog drain before judging again; the next assignment takes over.
    // fixedDiff is left alone: clearing it re-enabled the local vardiff, which could then hold a pooled connection above its assignment, and pooled shares are weighed at the assignment -- a k-fold under-credit until the next one arrived
  }
  retarget(c) {
    const v = this.vardiff; if (!v || c.fixedDiff || this.paused) return;
    const now = Date.now(), elapsed = (now - c.lastRetarget) / 1000;
    if (c.sharesSince < 8 && elapsed < v.window) return;
    if (elapsed < 2) return; // a burst of queued submits is not a rate
    const perShare = elapsed / Math.max(c.sharesSince, 0.5);
    let d = c.diff * v.targetSeconds / perShare;
    d = Math.min(c.diff * 4, Math.max(c.diff / 4, d)); d = Math.max(this.clamp(d), c.floorDiff ?? 0); // never below the pool's assignment
    if (d / c.diff > 1.4 || d / c.diff < 0.7) this.setDiff(c, d, `${c.sharesSince} shares in ${elapsed.toFixed(0)} s`);
    else { c.sharesSince = 0; c.lastRetarget = now; }
  }
  // without an assignment a miner's d= is its difficulty
  pin(c) { if (c.minerDiff && !this.assigned?.(c)) { c.fixedDiff = this.clamp(c.minerDiff); this.setDiff(c, c.fixedDiff, 'fixed by the miner'); } }
  // a miner's d=, as it said it: the lowest difficulty it accepts from a pool, or what it is pinned at without one
  minimumOf(user, pass) {
    const m = /(?:^|[,;\s])d=([0-9.eE+-]+)/.exec(String(pass ?? '')) ?? /,d=([0-9.eE+-]+)/.exec(String(user ?? ''));
    const d = m ? Number(m[1]) : 0; return d > 0 && Number.isFinite(d) ? Number(d.toPrecision(3)) : 0;
  }

  // whatever a miner sends, the answer is at worst a refusal: nothing it says may stop the gateway
  async handle(c, line) {
    let m; try { m = JSON.parse(line); } catch { return this.refuse(c, null, 20, 'bad json'); }
    if (m === null || typeof m !== 'object') return this.refuse(c, null, 20, 'not a request');
    // for the log if it leaves without authorizing. Only these two are quoted: anything else may carry a password
    if (c.user == null && typeof m.method === 'string') c.said = `${c.said ?? ''} ${m.method.slice(0, 40)}${/^mining\.(subscribe|configure)$/.test(m.method) ? JSON.stringify(m.params ?? null).slice(0, 200) : ''}`.slice(-600);
    try { await this.request(c, m.id ?? null, m.method, Array.isArray(m.params) ? m.params : []); }
    catch (e) { this.log(`stratum: ${c.remote} ${String(line).slice(0, 100)}: ${e.message}`); this.refuse(c, m.id ?? null, 20, 'bad request'); }
  }
  async request(c, id, method, params) {
    if (c.refused) return this.refuse(c, id, 24, 'not authorized');
    switch (method) {
      case 'mining.subscribe': {
        c.agent = String(params[0] ?? '').slice(0, 100);
        this.reply(c, id, this.dialect.subscribe(c, this.sidFor(c, params[1]))); c.subscribed = true; // sets c.en1
        clearTimeout(c.startTimer);
        if (c.started) { this.setDifficulty(c); this.renotify(c, true); } // again on the same connection: it waits for work
        else if (c.user != null && !c.authorizing) this.start(c); else c.startTimer = setTimeout(() => this.safely(c, () => this.start(c)), this.startWait);
        this.log(`stratum: ${c.remote} subscribed (${c.agent}) extranonce1 ${c.en1}`);
        return;
      }
      case 'mining.authorize': {
        const was = { user: c.user, minerDiff: c.minerDiff };
        c.user = String(params[0] ?? '').replace(/,d=[^,]*/, '');
        c.minerDiff = this.minimumOf(params[0], params[1]); const sent = c.notified;
        c.authorizing = true; try { await this.onAuthorize?.(c, c.user, String(params[1] ?? '')); c.authorizing = false; } catch (e) {
          this.log(`stratum: ${c.remote} authorize refused: ${e.message}`); this.refuse(c, id, 24, e.message);
          // whoever it already was, it stays. One that is nobody yet gets no work and is let go once it has the answer
          Object.assign(c, was, { authorizing: false }); if (c.user == null) { c.started = false; c.refused = true; clearTimeout(c.startTimer); setTimeout(() => c.sock.destroy(), 500).unref(); }
          return;
        }
        this.reply(c, id, true); this.log(`stratum: ${c.remote} authorized ${c.user}${c.identity ? ` as ${c.identity.mode} master ${c.identity.master.slice(0, 12)}…` : ''}`);
        if (!c.started) { if (c.subscribed) this.start(c); }
        else { this.pin(c); if (c.identity && this.job && c.notified === sent) this.renotify(c, true); } // its coinbase changed with its identity
        // and again a little later: a proxy still setting up its rig when the first job arrived leaves it on an old one
        if (!c.repeated) { c.repeated = true; for (const ms of this.repeatJob) setTimeout(() => { if (!c.sock.destroyed && c.started) this.safely(c, () => { this.setDifficulty(c); this.renotify(c, true); }); }, ms).unref(); }
        return;
      }
      case 'mining.suggest_difficulty': { const d = Math.max(this.clamp(Number(params[0])), this.clamp(c.minerDiff || 1e-9)); if (d > 0 && !this.assigned?.(c)) /* the pool's assignment is not the miner's to move */ { c.fixedDiff = d; this.setDiff(c, d, 'suggested by the miner'); } return this.reply(c, id, true); }
      case 'mining.configure': return this.reply(c, id, this.dialect.configure(c, params));
      case 'mining.extranonce.subscribe': return this.reply(c, id, true);
      case 'mining.submit': {
        const [user, jobId] = params.map((p) => String(p ?? ''));
        const job = this.jobs.get(jobId) ?? c.clones.get(jobId);
        if (!job) { c.notFound = (c.notFound ?? 0) + 1; this.stale = (this.stale ?? 0) + 1; c.lost = (c.lost ?? 0) + 1;
          // a rig that keeps submitting a job it was never sent looks connected and earns nothing (#7): only its owner can restart it
          if (c.lost >= STUCK && !c.stuck) { c.stuck = true; this.log(`stratum: ${c.remote} STUCK: ${c.lost} submits in a row for jobs it was not given, the last ${jobId.slice(0, 20)}, and none accepted since; the machine has to be restarted (${c.agent}, ${c.user})`); }
          if (c.notFound <= 3 || c.notFound % 100 === 0) this.log(`stratum: ${c.remote} job ${jobId} not found (${c.notFound} for this client; a marketplace counts these as rejects)`);
          return this.refuse(c, id, 21, 'job not found'); }
        c.lost = 0; const parsed = this.dialect.submit(c, params);
        if (parsed.error) return this.refuse(c, id, ...parsed.error);
        const { fields } = parsed;
        const diff = c.jobDiff.get(jobId) ?? c.diff, target = this.targetFor(diff);
        try {
          const r = await this.onShare({ job, work: c.jobWork.get(jobId), fields, user: c.user || user, client: c, diff, target });
          if (r.ok) {
            this.reply(c, id, true); if (c.stuck) { c.stuck = false; this.log(`stratum: ${c.remote} works again`); } c.sharesSince++; this.floodGuard(c); this.retarget(c);
            // a miner that mines one share per job and then waits (ratum's sia-test-miner) gets the same job again under a new id
            if (this.oneSharePerJob(c) && this.job && !c.sock.destroyed) this.renotify(c, false);
          } else this.refuse(c, id, r.code ?? 23, r.reason);
        } catch (e) { this.log(`stratum: share error ${e.message}`); this.refuse(c, id, 20, 'internal'); }
        return;
      }
      default: {
        if (this.onMethod) { try { const r = await this.onMethod(c, method, params); if (r !== undefined) return this.reply(c, id, r); } catch (e) { return this.refuse(c, id, 20, e.message); } }
        return this.refuse(c, id, 20, `unknown method ${method}`);
      }
    }
  }
}
