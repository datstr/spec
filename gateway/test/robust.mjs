// The whole gateway against a stand-in node on an easy chain: malformed stratum does not stop it, every job
// it sends is different work, and a block found while the node is not answering still reaches the node.
//   node gateway/test/robust.mjs
import { readdirSync } from 'node:fs'; import { join } from 'node:path';
import { standInNode, startGateway, miner, checker, sleep, until, ADDRESS } from './stand-in.mjs';
const t = checker(), { is } = t, submits = []; let down = 2; // submitblock fails this many times
const node = await standInNode({ bits: '207fffff', target: '7fffff' + '00'.repeat(29), submit: (hex) => { submits.push(hex); if (down-- > 0) throw new Error('Work queue depth exceeded'); return null; } });
const gw = await startGateway(node, ['--repeat-job', 'off', '--diff', '0.00001', '--vardiff', 'off', '--refresh', '1']);

const rude = miner(gw.port);
for (const l of ['null', '7', '[]', '"x"', '{"id":1,"method":"mining.submit","params":{}}', '{"id":2,"method":"mining.configure","params":null}', '{"id":3,"method":"mining.subscribe","params":[{"toString":1}]}', '{"id":4,"method":"mining.authorize","params":[{"toString":1}]}', '{"id":5,"method":{"toString":1}}', '{"id":6,"method":"mining.submit","params":[null,null,null]}']) rude.say(l);
await sleep(1500);
is('malformed messages: the gateway is still there and answering', [gw.exited, rude.replies.size > 0 && (await fetch(`http://127.0.0.1:${gw.api}/stats.json`)).status], [false, 200]);

const m = miner(gw.port); m.login(ADDRESS);
for (let i = 0; i < 25; i++) { m.say({ id: 100 + i, method: 'mining.authorize', params: [ADDRESS, 'x'] }); await sleep(120); } // each re-sends the job
const work = m.jobs.map((j) => JSON.stringify(j.slice(1, 7))); // everything but the id, ntime and the clean flag
is('every job sent is different work, whatever its time', [m.jobs.length > 25, new Set(work).size], [true, work.length]);

const h = m.mine(900, '000186'); // difficulty 0.00001, about 43,000 tries
const mined = Date.now(); await until(() => m.replies.has(900), 1000);
is('the miner is answered at once', [m.replies.get(900)?.result, Date.now() - mined < 1000], [true, true]);
await until(() => /accepted by the node/.test(gw.log));
is('a block found while the node fails is offered again until it is taken', [submits.length, new Set(submits).size, /accepted by the node/.test(gw.log)], [3, 1, true]);
is('and it was kept in a file meanwhile', readdirSync(join(gw.dir, '.datstr')).filter((f) => f.startsWith('block-btc-regtest-101-' + h)).length, 1);
gw.stop(); m.s.destroy(); rude.s.destroy(); node.close();
process.exit(t.bad ? 1 : 0);
