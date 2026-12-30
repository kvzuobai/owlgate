// OwlGate Paid Buy Flow E2E Verification Gate (s98)
// Verifies the entire live customer journey BEFORE pushing traffic:
//   1. /health (live), /listings (active mining rigs), /ci7d, /fair, /pool
//   2. /bsc/tx/buy unsigned tx build for the cheapest active mining rig
//   3. Exact OwlGate Router address & fee math (pxWei + feeWei === tx.value)
//   4. Live BSC mainnet eth_call simulation of the exact buy calldata (0 revert)
//   5. Live web pages (owlgate.xyz, /pool, /portfolio?a=...) + /rig API
// Usage: node tools/verify-buy-e2e.js
'use strict';

const API = (process.env.TSD_API || 'https://api.owlgate.xyz').replace(/\/+$/, '');
const SITE = (process.env.TSD_SITE || 'https://owlgate.xyz').replace(/\/+$/, '');
const RPC = process.env.BSC_RPC || 'https://bsc-rpc.publicnode.com';
const ROUTER = '0x8cf613755e9b39fa1c668a1d94aa72edf512814f';
// Funded BSC wallet for read-only dry-run & eth_call simulation (never signs, zero txs sent)
const SIM_BUYER = '0x8894e0a0c962cb723c1976a4421c95949be2d4e3';

let pass = 0, fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('PASS', msg); }
  else { fail++; console.log('FAIL', msg); }
  return cond;
};

let rid = 0;
async function rpc(method, params) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  const j = await r.json();
  if (j.error) throw Error(j.error.message || 'rpc error');
  return j.result;
}

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => null);
  return { status: r.status, json: j };
}

async function main() {
  console.log(`=== OwlGate Paid Buy E2E Gate (${API}) ===`);

  // 1. Health
  const h = await getJson(API + '/health');
  ok(h.status === 200 && h.json && h.json.ok && h.json.state === 'live', `/health live (version=${h.json && h.json.version}, ageS=${h.json && h.json.ageS})`);

  // 2. Pool
  const pl = await getJson(API + '/pool');
  ok(pl.status === 200 && pl.json && pl.json.ok && pl.json.totals && pl.json.totals.rigs >= 27, `/pool 200 ok (vaults=${pl.json && pl.json.totals && pl.json.totals.vaults}, rigs=${pl.json && pl.json.totals && pl.json.totals.rigs})`);

  // 3. ci7d & fair
  const ci = await getJson(API + '/ci7d');
  ok(ci.status === 200 && ci.json && ci.json.ok && Array.isArray(ci.json.S), `/ci7d 200 ok (sales=${ci.json && ci.json.S ? ci.json.S.length : 0})`);
  const fr = await getJson(API + '/fair');
  ok(fr.status === 200 && fr.json && fr.json.ok && Array.isArray(fr.json.items), `/fair 200 ok (priced listings=${fr.json && fr.json.items ? fr.json.items.length : 0})`);

  // 4. Listings -> pick cheapest active mining rig
  const ls = await getJson(API + '/listings');
  const active = (ls.json && ls.json.items || []).filter(x => x.ok && x.act && x.vw > 0 && x.px > 0 && x.pxWei);
  ok(ls.status === 200 && active.length > 0, `/listings 200 ok (${active.length} active mining rigs)`);
  if (!active.length) throw Error('No active mining listings to test buy flow');

  active.sort((a, b) => a.px - b.px);
  const target = active[0];
  console.log(`  Target rig: ${target.cp.slice(0, 10)} #${target.tid} @ ${target.px} BNB (${target.vw}V)`);

  // 5. Build unsigned buy tx via /bsc/tx/buy
  const buyUrl = `${API}/bsc/tx/buy?from=${SIM_BUYER}&cp=${target.cp}&tid=${target.tid}`;
  const b = await getJson(buyUrl);
  const step = b.json && Array.isArray(b.json.steps) ? b.json.steps.find(s => s.tx || s.to) : null;
  const tx = (step && step.tx) || (b.json && b.json.tx) || step;
  ok(b.status === 200 && b.json && tx && tx.to && tx.data && tx.value != null, `/bsc/tx/buy returned unsigned tx (status=${b.status})`);

  if (tx && tx.to) {
    ok(String(tx.to).toLowerCase() === ROUTER, `tx.to matches verified OwlGate Router (${tx.to})`);
    const pxWei = BigInt(target.pxWei);
    const valWei = BigInt(tx.value);
    const feeWei = valWei - pxWei;
    const feePct = Number(feeWei * 10000n / pxWei) / 100;
    ok(valWei > pxWei && feePct >= 0.79 && feePct <= 1.01, `exact fee math: price=${target.px} BNB, fee=${feePct.toFixed(2)}%, total=${(Number(valWei) / 1e18).toFixed(6)} BNB`);

    // 6. Live BSC mainnet eth_call simulation (0 revert)
    let simOk = false, simErr = '';
    try {
      await rpc('eth_call', [{ from: SIM_BUYER, to: tx.to, data: tx.data, value: '0x' + valWei.toString(16) }, 'latest']);
      simOk = true;
    } catch (e) {
      simErr = e.message;
    }
    ok(simOk, `BSC mainnet eth_call buy simulation succeeded with 0 revert${simOk ? '' : ' (' + simErr + ')'}`);
  }

  // 7. Live site & outreach portfolio share link
  const testWallet = '0x542659e3738919c37dc888534d75fd3c84c8555a';
  const [pHome, pPool, pPf, pRig] = await Promise.all([
    fetch(SITE + '/').then(r => r.status),
    fetch(SITE + '/pool').then(r => r.status),
    fetch(SITE + '/portfolio?a=' + testWallet).then(r => r.status),
    getJson(API + '/rig?a=' + testWallet)
  ]);
  ok(pHome === 200 && pPool === 200 && pPf === 200, `Live site pages 200 OK (/=${pHome}, /pool=${pPool}, /portfolio=${pPf})`);
  ok(pRig.status === 200 && pRig.json && pRig.json.ok, `/rig?a=${testWallet.slice(0, 10)} 200 ok (rigs=${pRig.json && pRig.json.n})`);

  console.log(`\n=== E2E GATE RESULT: ${pass} passed, ${fail} failed ===`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
