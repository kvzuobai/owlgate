// OwlGate agent gate, BNB Chain (s66): unsigned steps for TapeOut rigs on BSC, for agent wallets that can call a contract and sign EIP-712
// (Binance Agentic Wallet: `baw contract-call execute`, `baw sign-message`; any EOA). We never hold keys or funds.
//   /bsc/tx/buy?from=&cp=&tid=        buy a circuit-market listing through the OwlGate router (same call as the site's buy button), dry-run from `from`
//   /bsc/order/build?from=&cp=&tid=[&price=][&days=]   WBNB offer on one rig; price omitted = fair price v2 - 5%. Steps: wrap, approve, sign, post
// Step kinds as the X Layer gate: {kind:'tx', chainId, to, data, value} | {kind:'sign', typedData} | {kind:'post', url, body}.
// The offer template is the site's bidMake (tsd-bids parse accepts only that shape), so a signed agent offer lands in the same book as a human one.
const crypto = require('crypto');
const { ethers } = require('ethers');
const { SPI } = require('./og-agent.js')._; // Seaport 1.6 interface (cancel, incrementCounter), same contract address on BSC and X Layer

const CHAIN = 56, ROUTER = '0x8cf613755e9b39fa1c668a1d94aa72edf512814f', MINING = '0x7e2e0dc66a3bd9103e69b766afa62d9f7b697b46';
const SP = '0x0000000000000068f116a894984e2db1123eb395', WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', ZERO = '0x' + '0'.repeat(40), Z32 = '0x' + '0'.repeat(64), FEE_BPS = 75n;
const DOMAIN_T = [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
const W = n => BigInt(n).toString(16).padStart(64, '0'), isA = s => /^0x[0-9a-fA-F]{40}$/.test(s || ''), lc = s => String(s).toLowerCase();
const big = h => h && h !== '0x' ? BigInt(String(h).slice(0, 66)) : 0n, bnb = n => Number(n) / 1e18, tad = h => h && h.length >= 66 ? '0x' + h.slice(26, 66).toLowerCase() : null;

// same as the site's bidMake: offer = WBNB, consideration = the rig to the offerer (+ the fee in WBNB to the fee wallet)
function offerTemplate(off, cp, tid, p, start, end, salt, counter, free, feeTo) {
  const s = String, fe = s(p * FEE_BPS / 10000n); off = lc(off);
  const nft = { itemType: '2', token: lc(cp), identifierOrCriteria: s(tid), startAmount: '1', endAmount: '1', recipient: off };
  return { offerer: off, zone: ZERO, offer: [{ itemType: '1', token: WBNB, identifierOrCriteria: '0', startAmount: s(p), endAmount: s(p) }],
    consideration: free ? [nft] : [nft, { itemType: '1', token: WBNB, identifierOrCriteria: '0', startAmount: fe, endAmount: fe, recipient: lc(feeTo) }],
    orderType: '0', startTime: s(start), endTime: s(end), zoneHash: Z32, salt: s(salt), conduitKey: Z32, counter: s(counter) };
}

// o: {B (tsd-bids), rpc(method, params) (BSC), mc(calls) (BSC multicall), listings() (circuit market), fair(cp, vw, uw) -> {fair, sales, hours} | null,
//     cpus: [official processor addresses], feeTo, api (public base URL), enabled() (offers on)}
module.exports = function agentBsc(o) {
  // built orders kept 1 h by id: the agent POSTs {id, signature} to /bids, so an LLM never has to copy the order JSON back (it changed types: 400 shape)
  const PD = new Map(), keep = (order) => { const t = Date.now(); for (const [k, v] of PD) if (v.exp < t || PD.size > 2000) PD.delete(k); const id = crypto.randomBytes(12).toString('hex'); PD.set(id, { order, chain: CHAIN, exp: t + 3600e3 }); return id; };
  const q = (to, data) => o.rpc('eth_call', [{ to, data }, 'latest']), now = () => Math.floor(Date.now() / 1e3);
  const tx = (label, to, data, value = 0n) => ({ kind: 'tx', label, chainId: CHAIN, to, data, value: '0x' + BigInt(value).toString(16) });
  const dry = async (from, s) => { try { await o.rpc('eth_call', [{ from, to: s.to, data: s.data, value: s.value }, 'latest']); return null; } catch (e) { return String(e.message || e).slice(0, 160); } };
  const rigArgs = u => { const cp = lc(u.searchParams.get('cp') || ''), tid = String(u.searchParams.get('tid') || ''); return o.cpus.includes(cp) && /^\d{1,9}$/.test(tid) ? { cp, tid } : null; };
  // mining state of one rig (same reads as the bot): key -> rig record; word 9 = active, 19 = vw, 20 = uw
  async function power(cp, tid) {
    const k = await q(MINING, '0x10eafa00' + W(cp) + W(tid)); if (!big(k)) return { on: false, vw: 0, uw: 0 };
    const g = await q(MINING, '0x0527edc2' + k.slice(2)), w = i => Number(BigInt('0x' + (g.slice(2 + 64 * i, 66 + 64 * i) || '0')));
    return w(9) === 1 ? { on: true, vw: w(19), uw: w(20) } : { on: false, vw: 0, uw: 0 };
  }
  // Binance Agentic Wallet (Developer Mode): each step also carries the baw call. tx -> contract-call preview (value in decimal wei); sign -> sign-message preview,
  // whose --message is the full eth_signTypedData_v4 request string. Then: baw contract-call|sign-message execute --requestId <id from preview> --json
  const baw = (from, steps) => steps.map(s => s.kind === 'tx' ? { ...s, baw: { cmd: 'contract-call preview', args: { binanceChainId: '56', from, to: s.to, value: BigInt(s.value).toString(), inputData: s.data } } }
    : s.kind === 'sign' ? { ...s, baw: { cmd: 'sign-message preview', args: { binanceChainId: '56', signType: 'EIP712', message: JSON.stringify({ method: 'eth_signTypedData_v4', params: [from, JSON.stringify(s.typedData)] }) } } } : s);
  const wei = s => { s = String(s || ''); if (!/^\d{1,9}(\.\d{1,18})?$/.test(s)) return null; const p = ethers.parseEther(s); return p >= 10n ** 16n && p <= 500n * 10n ** 18n ? p : null; };

  async function buy(u) {
    const from = u.searchParams.get('from'), r = rigArgs(u);
    if (!isA(from) || !r) return [400, { error: 'need from, cp (official TapeOut or Behemoth processor) and tid' }];
    const l = o.listings().find(x => x.cp === r.cp && x.tid === r.tid && x.ok !== false);
    if (!l) return [404, { error: 'not listed on the circuit market' }];
    if (lc(from) === l.se) return [400, { error: 'own listing' }];
    const [bps, paused] = await Promise.all([q(ROUTER, '0xe868ce52' + W(from)), q(ROUTER, '0x5c975abb')]);
    if (big(paused)) return [503, { error: 'router paused' }];
    const px = BigInt(l.pxWei), fee = px * big(bps) / 10000n, f = l.act ? o.fair(r.cp, l.vw || 0, l.uw || 0) : null;
    const s = tx(`Buy rig #${r.tid} for ${bnb(px)} BNB + ${bnb(fee)} BNB OwlGate fee`, ROUTER, '0x24b6434b' + W(l.lid) + W(px), px + fee), e = await dry(from, s);
    if (e) return [409, { error: 'dry run failed, do not send', detail: e }];
    return [200, { chainId: CHAIN, from: lc(from), steps: baw(lc(from), [s]), dryRun: 'ok',
      summary: { cp: r.cp, tid: r.tid, priceBnb: bnb(px), feeBnb: bnb(fee), payBnb: bnb(px + fee), payWei: (px + fee).toString(), seller: l.se, mining: !!l.act, power: (l.vw || 0) + (l.uw || 0),
        fairBnb: f ? f.fair : null, underFairPct: f ? +((1 - bnb(px) / f.fair) * 100).toFixed(1) : null } }];
  }

  async function build(u) {
    if (!o.enabled()) return [403, { error: 'offers disabled' }];
    const from = u.searchParams.get('from'), r = rigArgs(u), days = Number(u.searchParams.get('days') || 3);
    if (!isA(from) || !r) return [400, { error: 'need from, cp (official TapeOut or Behemoth processor) and tid' }];
    if (![1, 3, 7].includes(days)) return [400, { error: 'days: 1 | 3 | 7' }];
    const a = lc(from), owner = tad(await q(r.cp, '0x6352211e' + W(r.tid)).catch(() => null));
    if (!owner) return [404, { error: 'rig not found' }]; if (owner === a) return [400, { error: 'you hold this rig' }];
    let p = null, fq = null;
    if (u.searchParams.get('price')) { p = wei(u.searchParams.get('price')); if (!p) return [400, { error: 'price: 0.01 to 500 (BNB, decimal)' }]; }
    else { const pw = await power(r.cp, r.tid); fq = pw.on ? o.fair(r.cp, pw.vw, pw.uw) : null;
      if (!fq) return [409, { error: pw.on ? 'too few recent sales of this power for a fair price; pass price=' : 'rig is not mining: no fair price; pass price=' }];
      p = ethers.parseEther((fq.fair * .95).toFixed(6)); if (p < 10n ** 16n) return [409, { error: 'fair -5% is under the 0.01 BNB minimum offer' }]; }
    const [wb, alw, ctr, nat, blk] = await Promise.all([q(WBNB, '0x70a08231' + W(a)), q(WBNB, '0xdd62ed3e' + W(a) + W(SP)), q(SP, '0xf07ec373' + W(a)), o.rpc('eth_getBalance', [a, 'latest']), o.rpc('eth_getBlockByNumber', ['latest', false])]);
    const fee = p * FEE_BPS / 10000n, steps = [], blockers = []; // s77: free offers ended 2026-10-29 (FREE_N = 0), always 0.75%
    const need = o.B.book(CHAIN).filter(x => x.offerer === a && x.kind !== 'list' && x.status === 'open').reduce((s, x) => s + BigInt(x.price), 0n) + p, wrap = big(wb) < p ? p - big(wb) : 0n;
    if (wrap > BigInt(nat)) blockers.push(`Wallet has ${bnb(BigInt(nat))} BNB, needs ${bnb(wrap)} BNB to wrap into WBNB for this offer (plus gas). Fund the wallet, then build again.`);
    if (wrap) steps.push(tx(`Wrap ${bnb(wrap)} BNB to WBNB`, WBNB, '0xd0e30db0', wrap));
    if (big(alw) < need) steps.push(tx(`Approve ${bnb(need)} WBNB for Seaport (exact amount, covers your open offers)`, WBNB, '0x095ea7b3' + W(SP) + W(need)));
    const t = now(), order = offerTemplate(a, r.cp, r.tid, p, Math.min(t, parseInt(blk.timestamp, 16)) - 60, t + days * 86400, BigInt('0x' + crypto.randomBytes(16).toString('hex')), big(ctr), false, o.feeTo);
    steps.push({ kind: 'sign', label: 'Sign the offer (free, no gas) with eth_signTypedData_v4', typedData: { types: { EIP712Domain: DOMAIN_T, ...o.B.TYPES }, primaryType: 'OrderComponents', domain: o.B.DOM[CHAIN], message: order } });
    steps.push({ kind: 'post', label: 'Publish the signed offer: POST this body, only the signature replaced (valid 1 h)', method: 'POST', url: o.api + '/bids', body: { id: keep(order), signature: '<signature from the sign step, 0x + 130 hex>' } });
    return [200, { chainId: CHAIN, from: a, ready: !blockers.length, blockers, steps: baw(a, steps),
      summary: { cp: r.cp, tid: r.tid, owner, offerWbnb: bnb(p), feeWbnb: bnb(fee), sellerGetsWbnb: bnb(p - fee), expires: Number(order.endTime),
        fairBnb: fq ? fq.fair : null, priceRule: fq ? `fair price - 5% (median of ${fq.sales} sales of this power, last ${fq.hours} h)` : 'your price',
        pays: 'you pay the WBNB only if the holder accepts; cancel any time with Seaport cancel' } }];
  }

  // cancel: hash = one order (Seaport cancel), all=1 = every order this wallet signed on BSC (incrementCounter); neither = list the wallet's open orders
  async function cancel(u) {
    const from = u.searchParams.get('from'), h = u.searchParams.get('hash');
    if (!isA(from)) return [400, { error: 'from' }]; const a = lc(from);
    if (u.searchParams.get('all') === '1') return [200, { chainId: CHAIN, from: a, steps: baw(a, [tx('Cancel ALL your Seaport orders on BNB Chain (incrementCounter)', SP, SPI.encodeFunctionData('incrementCounter', []))]) }];
    if (!h) return [200, { chainId: CHAIN, from: a, orders: o.B.book(CHAIN).filter(x => x.offerer === a && (x.status === 'open' || x.status === 'inactive')).map(x => ({ hash: x.hash, kind: x.kind, cp: x.cp, tid: x.tid, priceWbnb: bnb(BigInt(x.price)), status: x.status, expires: x.end })),
      note: 'cancel one: add &hash=<hash>; cancel all: &all=1' }];
    const r = o.B.one(h);
    if (!r || r.chain !== CHAIN || r.offerer !== a) return [404, { error: 'unknown order for this wallet' }];
    if (r.status !== 'open' && r.status !== 'inactive') return [409, { error: 'order not open', status: r.status }];
    return [200, { chainId: CHAIN, from: a, steps: baw(a, [tx(`Cancel ${r.kind} on rig #${r.tid}`, SP, SPI.encodeFunctionData('cancel', [[r.order]]))]) }];
  }

  const R = { '/bsc/tx/buy': buy, '/bsc/order/build': build, '/bsc/tx/cancel': cancel };
  route.pending = id => { const v = typeof id === 'string' && PD.get(id); return v && v.exp > Date.now() ? v : null; };
  return route;
  function route(p, u, res, send) {
    const f = R[p]; if (!f) return false;
    f(u).then(([c, b]) => send(res, c, b), e => { console.error('agent-bsc', p, e.message); send(res, 502, { error: 'chain read failed' }); });
    return true;
  }
};
module.exports._ = { offerTemplate };
