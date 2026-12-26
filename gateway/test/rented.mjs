// What rented rigs and the proxies in front of them need: nothing said before it is known who they are, no job
// id used again after a restart, their old extranonce when they ask for it, and a stuck one called stuck.
//   node gateway/test/rented.mjs
import { standInNode, startGateway, miner, checker, sleep, until, ADDRESS } from './stand-in.mjs';
import { pubkeyOf, signEvent } from '../lib/nostr.mjs';
const t = checker(), { is } = t, D = '000186'; // difficulty 0.00001
const node = await standInNode({ bits: '1d00ffff', target: '00000000ffff' + '00'.repeat(26) }), flags = ['--diff', '0.00001', '--vardiff', 'off', '--start-wait', '1'];
const [gw, second] = await Promise.all([startGateway(node, flags), sleep(1100).then(() => startGateway(node, [...flags, '--repeat-job', 'off']))]);
const subscribe = (m, en1) => m.say({ id: 1, method: 'mining.subscribe', params: ['rig', ...(en1 ? [en1] : [])] }), authorize = (m, pass = 'x') => m.say({ id: 2, method: 'mining.authorize', params: [ADDRESS, pass] });

const a = miner(gw.port), heard = []; a.s.on('data', (d) => { for (const l of String(d).split('\n')) if (/"method":"mining.set_difficulty"/.test(l)) heard.push(JSON.parse(l).params[0]); });
subscribe(a); await until(() => a.en1); await sleep(300); const early = [a.diff, a.jobs.length]; authorize(a, 'd=0.0002'); await until(() => a.jobs.length);
is('nothing is said before authorize', early, [null, 0]);
is('the first difficulty a rig hears is its own minimum, and one job with it', [heard, a.jobs.length], [[0.0002], 1]);
await sleep(2300); is('the job is said again a little later, as new work', [a.jobs.length, new Set(a.jobs.map((j) => j[2])).size], [2, 2]);

const mute = miner(gw.port); subscribe(mute); await until(() => mute.jobs.length, 3000); is('one that never authorizes is served after a short wait', [mute.diff, mute.jobs.length], [0.00001, 1]);
const gone = miner(gw.port); subscribe(gone, 'zz'); await until(() => gone.en1); gone.s.destroy(); await until(() => /without authorizing/.test(gw.log));
is('one that leaves first is logged with what it said', /without authorizing; it said .*mining\.subscribe.*"zz"/.test(gw.log), true);

const n1 = parseInt(gw.log.match(/ job ([0-9a-f]{8}) /)[1], 16), n2 = parseInt(second.log.match(/ job ([0-9a-f]{8}) /)[1], 16); is('job ids after a restart are ahead of those from before', [n2 > n1, Math.abs(Date.now() / 1000 - n1) < 60], [true, true]);

const taken = miner(gw.port); subscribe(taken, a.en1); await until(() => taken.en1); is('an extranonce in use is not given twice', taken.en1 !== a.en1, true);
a.mine(9, '000010'); await until(() => a.replies.has(9)); const was = a.en1; a.s.destroy(); await sleep(200); const back = miner(gw.port); subscribe(back, was); authorize(back, 'd=0.0002'); await until(() => back.jobs.length); is('a rig that comes back gets its old one', back.en1, was);
back.mine(20, '000010'); await until(() => back.replies.has(20)); is('and does not repeat the work it did before', back.replies.get(20)?.result, true);
const far = (parseInt(mute.en1, 16) + 6).toString(16).padStart(8, '0'), ahead = miner(gw.port); subscribe(ahead, far); await until(() => ahead.en1);
const more = Array.from({ length: 10 }, () => miner(gw.port)); for (const m of more) subscribe(m); await until(() => more.every((m) => m.en1));
is('new ones step over one that was resumed', [ahead.en1, new Set([...more, ahead, back, mute, taken].map((m) => m.en1)).size], [far, 14]);

for (let i = 0; i < 25; i++) back.say({ id: 100 + i, method: 'mining.submit', params: ['u', '00000001', '00'.repeat(8), '00000000', '00000000'] }); await until(() => back.replies.has(124));
const stats = async () => JSON.stringify(await (await fetch(`http://127.0.0.1:${gw.api}/stats.json`)).json());
is('a rig on a job it was never given is called stuck, once', [(gw.log.match(/STUCK/g) ?? []).length, /"stuck":true,"not_found":25/.test(await stats())], [1, true]);
back.mine(200, '000010', '00000000000000aa'); await until(() => back.replies.has(200)); is('until its work is good again', [back.replies.get(200)?.result, /works again/.test(gw.log), /"stuck":true/.test(await stats())], [true, true, false]);
// the reviewer's cases
const twice = miner(second.port); subscribe(twice); authorize(twice); await until(() => twice.jobs.length); const e1 = twice.en1; subscribe(twice); await until(() => twice.jobs.length > 1); is('subscribing again keeps the session and brings a job', [twice.en1 === e1, twice.jobs.length], [true, 2]);
const J = twice.jobs.at(-1), crowd = Array.from({ length: 40 }, () => miner(second.port)); for (const m of crowd) { subscribe(m); authorize(m, 'd=0.0002'); m.say({ id: 3, method: 'mining.authorize', params: [ADDRESS, 'd=0.0004'] }); m.say({ id: 4, method: 'mining.authorize', params: [ADDRESS, 'd=0.0002'] }); } await until(() => crowd.every((m) => m.replies.has(4)));
twice.jobs.push(J); twice.mine(30, D); await until(() => twice.replies.has(30)); is('a crowd logging in does not take away a job in hand', twice.replies.get(30)?.result, true); for (const m of crowd) m.s.destroy();
for (let i = 0; i < 20; i++) for (const j of ['00000001', J[0]]) twice.say({ id: 200 + i, method: 'mining.submit', params: ['u', j, '00'.repeat(8), J[7], '0000000' + (i % 10)] }); await sleep(300); is('a rig that also submits known jobs is not stuck', /STUCK/.test(second.log), false);
const pw = miner(second.port); subscribe(pw); pw.say({ id: 2, method: 'login', params: { pass: 'hunter3' } }); await sleep(100); pw.s.destroy(); const early2 = miner(second.port); early2.say({ id: 1, method: 'mining.configure', params: [['version-rolling'], {}] }); await sleep(100); early2.s.destroy(); await sleep(100);
is('what it said is logged without a password', [/it said mining\.subscribe.* login$/m.test(second.log), /hunter/.test(second.log), /it said mining\.configure/.test(second.log)], [true, false, true]);
const odd = miner(second.port); subscribe(odd, { toString: 1 }); authorize(odd); await until(() => odd.jobs.length); is('a strange session request gets a session', /^[0-9a-f]{8}$/.test(odd.en1), true);
const sk = '11'.repeat(32), chain = 'btc:regtest'; odd.say({ id: 5, method: 'mining.datstr_worker', params: [pubkeyOf(sk)] }); await until(() => odd.replies.has(5)); const w = odd.replies.get(5).result;
odd.say({ id: 6, method: 'mining.datstr_identity', params: [signEvent(sk, { kind: 33401, tags: [], content: { chain, payout: { [chain]: 'abcde' } } }), signEvent(sk, { kind: 33402, tags: [], content: { worker: w.worker, consent: w.consent, chains: { [chain]: {} } } })] }); await until(() => odd.replies.has(6)); is('a payout that is not whole bytes is refused, and the gateway goes on', [/no payout script/.test(JSON.stringify(odd.replies.get(6).error)), second.exited], [true, gw.exited]);
// a wrong payout address is refused before any work, a plain name is the gateway's own
const refusals = []; for (const [user, first] of [['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 1], [ADDRESS.slice(0, -1) + (ADDRESS.endsWith('q') ? 'p' : 'q') + '.rig', 1], ['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', 0], ['tb1short', 1], ['0x' + '4b'.repeat(20), 1]]) {
  const m = miner(second.port); let closed = false; m.s.on('close', () => (closed = true)); if (first) subscribe(m); m.say({ id: 2, method: 'mining.authorize', params: [user, 'd=0.0002'] }); if (!first) subscribe(m); await until(() => closed, 3000); refusals.push([/not a payout address/.test(JSON.stringify(m.replies.get(2)?.error)), m.jobs.length, closed]); }
is('an address of another chain, or a mistyped one, is refused and let go without work', refusals, Array(5).fill([true, 0, true]));
is('and it is in the log', /authorize refused: not a payout address on btc:regtest: bc1qw508/.test(second.log), true);
const named = miner(second.port); named.login('rig1'); await until(() => named.jobs.length); is('a plain name is served', [named.replies.get(2)?.result, named.jobs.length], [true, 1]);
named.say({ id: 7, method: 'mining.authorize', params: ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'x'] }); await until(() => named.replies.has(7)); await sleep(700); named.mine(8, D); await until(() => named.replies.has(8)); is('a wrong second name does not end a session that works', [!!named.replies.get(7).error, named.replies.get(8)?.result], [true, true]);
gw.stop(); second.stop(); node.close(); process.exit(t.bad ? 1 : 0);
