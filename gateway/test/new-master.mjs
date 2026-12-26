// The gateway's guard on the coordinator's split when a miner has only just joined: a split that pays it is
// taken at once, one that pays a script nobody registered is still refused, whatever the list's state.
//   node gateway/test/new-master.mjs
import http from 'node:http';
import { standInNode, startGateway, checker, until } from './stand-in.mjs';
import { SCHEMA } from '../lib/engine.mjs'; import { signEvent, randomKey } from '../lib/nostr.mjs';
const { attachWsServer } = await import(`${SCHEMA}/codec/ws.js`);
const t = checker(), { is } = t, NET = 'btc:regtest', KEY = randomKey(), [A, B, C, D, E] = ['11', '22', '33', '44', '55'].map((x) => '0014' + x.repeat(20));

// a stand-in coordinator: a list of masters over HTTP, and splits when told to
let list = [A], asked = 0, status = 200, say = null;
const server = http.createServer((q, r) => { if (q.url !== '/masters.jsonl') return r.end('{}'); asked++; r.statusCode = status; r.end(status === 200 ? list.map((payout) => JSON.stringify({ payout })).join('\n') : ''); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const split = (...pays) => { const event = signEvent(KEY, { kind: 23403, tags: [['chain', NET], ['h', '101']], content: { chain: NET, height: 101, outputs: pays.map((s) => [s, Math.floor(5e9 / pays.length)]), window: {}, owed: [], n: Math.random() } }); say({ type: 'split', event }); return event.id; };
attachWsServer(server, (client) => { say = (o) => client.send(new TextEncoder().encode(JSON.stringify(o)));
  client.onMessage((p) => { if (JSON.parse(new TextDecoder().decode(p)).type === 'hello') { say({ type: 'welcome', pool: signEvent(KEY, { kind: 33400, tags: [], content: { chain: NET } }), split: null }); split(A); } }); client.onClose(() => {}); });

const node = await standInNode({ bits: '1d00ffff', target: '00000000ffff' + '00'.repeat(26) });
const gw = await startGateway(node, ['--pool', `ws://127.0.0.1:${server.address().port}/ws`]);
const refused = () => (gw.log.match(/REFUSED: pays/g) ?? []).length;
// the split that is served after this one was sent, or 'refused'
const outcome = async (...pays) => { const n = refused(), id = split(...pays); await until(() => refused() > n || new RegExp(`split ${id.slice(0, 8)}`).test(gw.log), 3000); return refused() > n ? 'refused' : new RegExp(`split ${id.slice(0, 8)}`).test(gw.log) ? 'served' : 'nothing'; };

await until(() => /1 outputs/.test(gw.log)); is('the first split is taken, on one look at the list', asked, 1);
list.push(B); is('a miner that joined since is paid by the next split', [await outcome(A, B), asked], ['served', 2]);
is('a split that pays only known ones needs no look', [await outcome(B, A), asked], ['served', 2]);
is('one that pays a script nobody registered is refused', [await outcome(A, C), asked], ['refused', 3]);
is('and the next good one is taken', await outcome(A, B), 'served');
status = 503; is('a list that cannot be read lets no stranger in', await outcome(A, D), 'refused');
is('and is not taken for an empty one', [await outcome(A, E), await outcome(A, B)], ['refused', 'served']);
status = 200; list.push(D); is('when it can be read again, the miner is paid', await outcome(A, D), 'served');
gw.stop(); node.close(); server.close(); server.closeAllConnections(); process.exit(t.bad ? 1 : 0);
