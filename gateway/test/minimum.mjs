// A miner's minimum difficulty (d=) with a coordinator: it is stated in the miner's signed descriptor before
// any work, the assignment that comes back is what is mined and named in the share, and it stays the miner's own.
//   node gateway/test/minimum.mjs
import http from 'node:http';
import { standInNode, startGateway, miner, checker, sleep, until, ADDRESS } from './stand-in.mjs';
import { SCHEMA } from '../lib/engine.mjs'; import { signEvent, verifyEvent, randomKey, content } from '../lib/nostr.mjs'; import { targetForDifficulty } from '../lib/target.mjs'; import { shareCommitment } from '../lib/block.mjs';
const hash = await import(`${SCHEMA}/codec/hash.js`);
const { attachWsServer } = await import(`${SCHEMA}/codec/ws.js`);
const t = checker(), { is } = t, NET = 'btc:regtest', hex = (b) => Buffer.from(b).toString('hex');

// a stand-in coordinator: assigns each master 0.00002, or its stated minimum; keeps the shares
const KEY = randomKey(), masters = new Map(), assigned = new Map(), shares = []; let say = null, clock = Math.floor(Date.now() / 1000);
const assign = (master, difficulty) => { const target = hex(targetForDifficulty(difficulty)), ev = signEvent(KEY, { kind: 23402, created_at: clock++, tags: [['p', master], ['chain', NET]], content: { chain: NET, master, target, difficulty, from: 0 } }); assigned.set(master, { id: ev.id, target }); say({ type: 'assignment', event: ev }); };
const server = http.createServer((q, r) => r.end('{}')); await new Promise((r) => server.listen(0, '127.0.0.1', r));
attachWsServer(server, (client) => { say = (o) => client.send(new TextEncoder().encode(JSON.stringify(o)));
  client.onMessage((p) => { const m = JSON.parse(new TextDecoder().decode(p));
    if (m.type === 'share') return shares.push(m.event);
    if (!m.descriptor) return; const d = m.descriptor, c = content(d); masters.set(d.pubkey, { min: c.minDifficulty ?? null, payout: c.payout[NET], signed: verifyEvent(d) });
    if (m.type === 'hello') { say({ type: 'welcome', pool: signEvent(KEY, { kind: 33400, tags: [], content: { chain: NET } }), split: null }); say({ type: 'split', event: signEvent(KEY, { kind: 23403, tags: [['chain', NET], ['h', '101']], content: { chain: NET, height: 101, outputs: [], window: {}, owed: [] } }) }); }
    if (c.minDifficulty === 0.005) return; // this one is never answered
    assign(d.pubkey, Math.max(c.minDifficulty ?? 0, 0.00002)); }); client.onClose(() => {}); });

const node = await standInNode({ bits: '1d00ffff', target: '00000000ffff' + '00'.repeat(26) });
const gw = await startGateway(node, ['--repeat-job', 'off', '--diff', '0.00001', '--vardiff-min', '0.00001', '--pool', `ws://127.0.0.1:${server.address().port}/ws`]);
const withMin = (n) => [...masters].filter(([, m]) => m.min === n);

const small = miner(gw.port); small.login(ADDRESS + '.small'); await until(() => small.diff === 0.00002);
const rig = miner(gw.port); rig.login(ADDRESS + '.rig', 'd=0.0001'); await until(() => withMin(0.0001).length); await sleep(300);
is('the minimum is in a descriptor signed before any work', [withMin(0.0001).length, withMin(0.0001)[0]?.[1].signed, shares.length], [1, true, 0]);
is('the rig mines at it, the small miner at the same address as before', [rig.diff, small.diff], [0.0001, 0.00002]);
is('each has been sent one job: the pool\'s assignment was waited for', [rig.jobs.length, small.jobs.length], [1, 1]);
is('the gateway\'s own floor is stated too', [...masters.values()].map((m) => m.min).sort(), [0.00001, 0.00001, 0.0001]);
is('both are paid at that address', new Set([...masters.values()].map((m) => m.payout)).size, 1);

const [master] = withMin(0.0001)[0]; rig.mine(10, assigned.get(master).target); await until(() => shares.length && rig.replies.has(10));
is('its share names the assignment and exactly its target', [rig.replies.get(10)?.result, shares.length, content(shares[0] ?? {})?.assignment, content(shares[0] ?? {})?.target], [true, 1, assigned.get(master).id, assigned.get(master).target]);
const jobs = rig.jobs.length; assign(master, 0.0004); await until(() => rig.diff === 0.0004);
is('the pool can still raise it, and the job follows', [rig.diff, rig.jobs.length], [0.0004, jobs + 1]);
const inFlight = rig.jobs.at(-2), was = content(shares[0])?.assignment; rig.jobs.push(inFlight); shares.length = 0; rig.mine(11, hex(targetForDifficulty(0.0001)), '0000000000000002'); rig.jobs.pop(); await until(() => shares.length);
is('work under way when it changed is credited at the assignment it was sent with', [rig.replies.get(11)?.result, content(shares[0] ?? {})?.assignment === was, was === assigned.get(master).id], [true, true, false]);
const c0 = content(shares[0]).coinbase, bound = (id) => c0.includes(shareCommitment(hash, shares[0].pubkey, id));
is('and its coinbase names that one', [bound(was), bound(assigned.get(master).id), bound(null)], [true, false, false]);
const n = rig.jobs.length; assign(master, 0.0004); await until(() => rig.jobs.length > n); await sleep(100);
is('a new assignment at the same difficulty is a new job', rig.jobs.length, n + 1);
rig.say({ id: 20, method: 'mining.suggest_difficulty', params: [0.00001] }); await until(() => rig.replies.has(20)); await sleep(100);
is('a suggestion cannot move it off its assignment', rig.diff, 0.0004);
const again = miner(gw.port); again.login(ADDRESS + '.rig2', 'd=0.0001'); await until(() => again.diff === 0.0004);
is('a second rig with the same minimum shares the identity and its assignment', [again.diff, withMin(0.0001).length], [0.0004, 1]);
const stranger = miner(gw.port); stranger.login(ADDRESS + '.x', 'd=0.5'); await until(() => stranger.diff === 0.5); await sleep(300);
is('a stranger at the address with a huge minimum moves nobody else', [stranger.diff, rig.diff, small.diff], [0.5, 0.0004, 0.00002]);
const own = miner(gw.port); own.login('myrig', 'd=0.0002'); await until(() => own.diff === 0.0002);
is('a rig of the gateway\'s own, with no address, states its minimum too', [own.diff, withMin(0.0002).length], [0.0002, 1]);
const early = miner(gw.port); early.say({ id: 2, method: 'mining.authorize', params: [ADDRESS + '.early', 'd=0.0002'] }); await sleep(200); early.say({ id: 1, method: 'mining.subscribe', params: ['test'] }); await until(() => early.jobs.length); await sleep(100);
is('authorize before subscribe: the assignment is the first it hears', [early.diff, early.jobs.length], [0.0002, 1]);
const plain = miner(gw.port); plain.say({ id: 2, method: 'mining.authorize', params: [ADDRESS + '.plain', 'x'] }); await sleep(200); plain.say({ id: 1, method: 'mining.subscribe', params: ['test'] }); await until(() => plain.jobs.length); await sleep(100);
is('also without a minimum: it hears its difficulty before its job', [plain.diff, plain.jobs.length], [0.00002, 1]);
const before = masters.size; for (let i = 0; i < 200; i++) small.say({ id: 1000 + i, method: 'mining.authorize', params: [ADDRESS + '.small', `d=${0.001 + i * 0.00001}`] }); await until(() => small.replies.has(1199)); await sleep(200);
is('two hundred different minimums make three identities', masters.size - before, 3);
for (const [i, d] of ['d=0', 'd=-5', 'd=1e999', 'd=e', 'd=.'].entries()) { const o = miner(gw.port); o.login(`${ADDRESS}.o${i}`, d); await until(() => o.diff === 0.00002, 3000); is(`${d} is no minimum`, o.diff, 0.00002); o.s.destroy(); }
const unheard = miner(gw.port), at = Date.now(); unheard.login(ADDRESS, 'd=0.005'); await until(() => unheard.jobs.length); is('a pool that does not answer delays work by a second, no more', [unheard.diff, Date.now() - at > 800, Date.now() - at < 2500], [0.005, true, true]);
is('the gateway is still there', gw.exited, false);
gw.stop(); node.close(); server.close(); server.closeAllConnections(); process.exit(t.bad ? 1 : 0);
