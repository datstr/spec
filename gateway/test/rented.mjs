// What rented rigs and the proxies in front of them need: nothing said before it is known who they are, no job
// id used again after a restart, their old extranonce when they ask for it, and a stuck one called stuck.
//   node gateway/test/rented.mjs
import { standInNode, startGateway, miner, checker, sleep, until, ADDRESS } from './stand-in.mjs';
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

is('job ids after a restart are not those from before', a.jobs[0][0].slice(0, 8) !== second.log.match(/ job ([0-9a-f]{8}) /)[1] && !/^000000/.test(a.jobs[0][0]), true);

const taken = miner(gw.port); subscribe(taken, a.en1); await until(() => taken.en1); is('an extranonce in use is not given twice', taken.en1 !== a.en1, true);
const was = a.en1; a.s.destroy(); await sleep(200); const back = miner(gw.port); subscribe(back, was); authorize(back); await until(() => back.jobs.length); is('a rig that comes back gets its old one', back.en1, was);
back.mine(20, D); await until(() => back.replies.has(20)); is('and its work on it is good', back.replies.get(20)?.result, true);
const far = (parseInt(mute.en1, 16) + 6).toString(16).padStart(8, '0'), ahead = miner(gw.port); subscribe(ahead, far); await until(() => ahead.en1);
const more = Array.from({ length: 10 }, () => miner(gw.port)); for (const m of more) subscribe(m); await until(() => more.every((m) => m.en1));
is('new ones step over one that was resumed', [ahead.en1, new Set([...more, ahead, back, mute, taken].map((m) => m.en1)).size], [far, 14]);

for (let i = 0; i < 25; i++) back.say({ id: 100 + i, method: 'mining.submit', params: ['u', '00000001', '00'.repeat(8), '00000000', '00000000'] }); await until(() => back.replies.has(124));
const stats = async () => JSON.stringify(await (await fetch(`http://127.0.0.1:${gw.api}/stats.json`)).json());
is('a rig on a job it was never given is called stuck, once', [(gw.log.match(/STUCK/g) ?? []).length, /"stuck":true,"not_found":25/.test(await stats())], [1, true]);
back.mine(200, D, '00000000000000aa'); await until(() => back.replies.has(200)); is('until its work is good again', [back.replies.get(200)?.result, /works again/.test(gw.log), /"stuck":true/.test(await stats())], [true, true, false]);
gw.stop(); second.stop(); node.close(); process.exit(t.bad ? 1 : 0);
