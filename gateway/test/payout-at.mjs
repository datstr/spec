// The address an audit compares a split with: the one in force then, as the master signed it.
//   node gateway/test/payout-at.mjs
import { payoutAt } from '../lib/split.mjs';
let bad = 0; const is = (what, got, want) => { const ok = got === want; if (!ok) bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `: ${got}, expected ${want}`}`); };
const C = 'btc:testnet5', rec = (pubkey, created_at, payout, copy = 'x') => ({ pubkey, payout: copy, descriptor: { pubkey, created_at, content: JSON.stringify({ payout }) } });
const R = [rec('a', 200, { [C]: '00BB' }), rec('a', 100, { [C]: '00aa' }), rec('b', 50, '00cc'), { ...rec('c', 10, '00dd'), pubkey: 'b' }];
is('before the change: the old address', payoutAt(R, 'a', C, 150), '00aa');
is('from the change on: the new one, whatever the order of the lines', payoutAt(R, 'a', C, 200), '00bb');
is('a snapshot with no time: the newest', payoutAt(R, 'a', C, undefined), '00bb');
is('one script for every chain, and a line under another master\'s descriptor does not count', payoutAt(R, 'b', C, 60), '00cc');
is('none signed yet', payoutAt(R, 'a', C, 99), undefined);
process.exit(bad ? 1 : 0);
