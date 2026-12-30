// TSD API (D42 Remaster P1). Read-only indexer + HTTP API + SSE for CMKT circuit listings and sales.
// Public chain data only: no keys, no txs, no user data. The site must keep working without it (falls back to direct RPC).
// Usage: node tsd-api.js [--once] [--port=8787] [--state=<dir>]     (pm2: pm2 start tools/tsd-api.js --name tsd-api)
//   --once  bootstrap/catch up, print a summary, exit (no HTTP)
// Env: API_PORT (8787), API_HOST (127.0.0.1, nginx in front), API_DIR (tools/api-data), RPC_URLS (comma list),
//      ALLOW_ORIGIN (*), WATCH_DIR (watchtower status.json dir, default tools/watch-data), TRADE_DAYS (7), POLL_MS (3000)
// Endpoints (GET): /health /listings (mining processors; ?all=1 every CMKT listing; items[].src=cmkt, ext[] = other-market asks, D52) /trades?hours=24 (items[].by = Sold buyer, often the router; buyer = real end buyer, via = router when differs) /stats /config.json /stream (SSE: snapshot, head, delta, ping)
// Indexing: every POLL_MS read logs up to head-CONF (reorg margin), CMKT Listed/Sold/Delisted/PriceChanged + circuit Transfer
// mark listings dirty, dirty ones are re-read with eth_call at that block (chain = source of truth, events only trigger reads).
// Full re-read every FULL_S. Reorg: stored block hash mismatch => rewind REWIND blocks and re-read everything.
// Persistence: one JSON file (atomic rename). P2 bids: SQLite order store in tsd-bids.js (bids.db in API_DIR), Seaport logs come from the same cycle.
// Bids: GET /bids[?cp=&tid=|?offerer=] /free?wallet= (free offers left)  POST /bids /bids/refresh. POST /bids only when BIDS_ENABLED=1 (kill switch, default off).
// LITE=1: skip CMKT listings/trades (anvil E2E only).
const fs = require('fs'), path = require('path'), http = require('http'), zlib = require('zlib');
const { ethers } = require('ethers');
const B = require('./tsd-bids.js'), X = require('./tsd-ext.js'), G = require('./tsd-agg.js'), SE = require('./tsd-seats.js');

const CMKT = '0x6feebbebc07bcb90bd1ac8b0cf9baa4f0ff2b46f', MC = '0xca11bde05977b3631167028862be2a173976ca11',
  MINING = '0x7e2e0dc66a3bd9103e69b766afa62d9f7b697b46',
  CORE = ['0xb1024b89886b9a34aa4ff5f31c411d708b20a14c', '0x1f5cb4aeae1807bf60c3b9c0d8adbcc14e91f12c'],
  T_TR = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  T_LI = '0x723f73331eaee88eec7fc68ef60ab6ed15e4b90d0472b55eb92fa43910bab6dd', T_SO = '0x2938a0a3a4a7c19c3a1fe6ef25340b7acd26dfac11de87836084d42fccc18656',
  T_CL = '0x0508a8b4117d9a7b3d8f5895f6413e61b4f9a2df35afbfb41e78d0ecfff1843f',
  T_DE = '0xd42ab404868acd93610bdba51d0b4ae458bc5b37febb299ae73fe44060fa9882', T_PC = '0x8aa4fa52648a6d15edce8a179c792c86f3719d0cc3c572cf90f91948f0f2cb68';
// curated listing (tools/listed.json, shared with the site via /listings + /config.json): CPUS = every enabled BNB CPU (market, listings, trades); MINERS = those that mine BEM (rigs, other-market asks, bids)
let LISTED = []; try { LISTED = JSON.parse(fs.readFileSync(path.join(__dirname, 'listed.json'), 'utf8')).cpus.filter(c => c.on && c.chain === 56 && /^0x[0-9a-f]{40}$/.test(c.address)).map(c => ({ cp: c.address, name: String(c.name || ''), mining: !!c.mining, cert: !!c.cert, at: c.listedAt || null })); } catch (e) { console.error('listed.json', e.message); }
const CPUS = [...new Set([...CORE, ...LISTED.map(c => c.cp)])], MINERS = [...new Set([...CORE, ...LISTED.filter(c => c.mining).map(c => c.cp)])];
const CONF = 2, REWIND = 30, FULL_S = 600, MAX_STEP = 5000, BT = 0.45, VERSION = 's98-2026-12-06';

try { for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2]; } } catch (e) {}
const argv = process.argv.slice(2), has = f => argv.includes(f), argOf = k => (argv.find(a => a.startsWith(k + '=')) || '').slice(k.length + 1);
const E = process.env;
const DIR = argOf('--state') || E.API_DIR || path.join(__dirname, 'api-data');
const WATCH_DIR = E.WATCH_DIR || path.join(__dirname, 'watch-data');
const PORT = Number(argOf('--port') || E.API_PORT || 8787), HOST = E.API_HOST || '127.0.0.1';
const RPCS = (E.RPC_URLS || 'https://bsc-rpc.publicnode.com,https://tapeout.net/rpc,https://bsc-dataseed.binance.org').split(',').map(s => s.trim()).filter(Boolean);
const MC_Z = Number(E.MC_Z || 200), MC_PAR = Number(E.MC_PAR || 3); // tapeout.net: 200x3 ~2-5x faster than 500x1; more in flight -> timeouts
const TRADE_DAYS = Number(E.TRADE_DAYS || 7), POLL_MS = Number(E.POLL_MS || 3000), ALLOW_ORIGIN = E.ALLOW_ORIGIN || '*', LITE = E.LITE === '1';

// ---- chain helpers (same decoding as app/index.html) ----
const W = n => BigInt(n).toString(16).padStart(64, '0'), hx = n => '0x' + n.toString(16);
const wd = (h, i) => BigInt('0x' + (String(h).replace(/^0x/, '').substr(i * 64, 64) || '0'));
const nw = (h, i, d = 0) => Number(wd(h, i)) / 10 ** d;
const ad = (h, i) => '0x' + String(h).replace(/^0x/, '').substr(i * 64 + 24, 40).toLowerCase();
const tad = x => '0x' + String(x).slice(26).toLowerCase();
const ZERO = '0x' + '0'.repeat(40);
let rid = 0;
// run fn over items with at most n in flight; results keep input order
async function pool(items, n, fn) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }
async function post(url, method, params, ms = 10000) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }), signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw Error('http ' + r.status);
  const j = await r.json(); if (j.error) throw Error(j.error.message || 'rpc error'); return j.result;
}
async function rpc(method, params, urls = RPCS) { let e; for (const u of urls) for (let k = 0; k < 2; k++) try { return await post(u, method, params); } catch (x) { e = x; } throw e; }
// getLogs: cap span at 9999 (publicnode 10k limit) with gentle concurrency, pacing & backoff
async function logs(f, from, to, span = 9999) {
  span = Math.min(span, 9999);
  const st = []; for (let a = from; a <= to; a += span) st.push(a);
  const pace = st.length > 4 ? 150 : 0;
  const parts = await pool(st, 2, async a => {
    const b = Math.min(to, a + span - 1), p = [{ ...f, fromBlock: hx(a), toBlock: hx(b) }];
    for (let k = 0; k < 3; k++) {
      try { const r = await post(RPCS[0], 'eth_getLogs', p, 20000); if (!Array.isArray(r)) throw Error('bad logs'); if (pace) await new Promise(z => setTimeout(z, pace)); return r; }
      catch (e) { if (k < 2) await new Promise(z => setTimeout(z, 900 * (k + 1))); else return b - a + 1 > MAX_STEP ? logs(f, a, b, Math.ceil((b - a + 1) / 2)) : rpc('eth_getLogs', p); }
    }
  });
  return parts.flat();
}
const I3 = new ethers.Interface(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])']);
async function mc(calls, tag = 'latest', z = MC_Z) {
  const st = []; for (let i = 0; i < calls.length; i += z) st.push(i);
  const parts = await pool(st, MC_PAR, async i => {
    const data = I3.encodeFunctionData('aggregate3', [calls.slice(i, i + z).map(([t, d]) => [t, true, d])]);
    const r = await rpc('eth_call', [{ to: MC, data }, tag]);
    return I3.decodeFunctionResult('aggregate3', r)[0].map(x => x.success && x.returnData !== '0x' ? x.returnData : null);
  });
  return parts.flat();
}
async function block(n) { const b = await rpc('eth_getBlockByNumber', [hx(n), false]); if (!b) throw Error('no block ' + n); return { n, hash: b.hash, ts: parseInt(b.timestamp, 16) }; }

// Read listings at block tag. Returns {lid: rec|null}; null = no longer active. Mining weights only for the two mining processors.
async function readListings(ids, tag) {
  const out = {}; if (!ids.length) return out;
  const r = await mc(ids.map(id => [CMKT, '0xde74e57b' + W(id)]), tag);
  const L = [];
  ids.forEach((id, k) => {
    const h = r[k]; if (!h || ad(h, 0) === ZERO) { out[id] = null; return; }
    const pw = wd(h, 2);
    L.push(out[id] = { lid: Number(id), se: ad(h, 0), cp: ad(h, 1), pxWei: pw.toString(), px: Number(pw) / 1e18, tid: wd(h, 4).toString(), ok: null, act: false, vw: 0, uw: 0 });
  });
  const M = L.filter(x => CPUS.includes(x.cp)), n = M.length;
  if (n) {
    const o = await mc([...M.map(x => [x.cp, '0x6352211e' + W(x.tid)]), ...M.map(x => [MINING, '0x10eafa00' + W(x.cp) + W(x.tid)])], tag);
    // CMKT checks the approval at buy time (no escrow): a seller who revoked it leaves a listing that reverts (audit s35: 4 of 324)
    const ap = await mc(M.flatMap(x => [[x.cp, '0x081812fc' + W(x.tid)], [x.cp, '0xe985e9c5' + W(x.se) + W(CMKT)]]), tag);
    const g = await mc(M.map((x, k) => [MINING, '0x0527edc2' + (o[n + k] ? o[n + k].slice(2) : W(0))]), tag);
    M.forEach((x, k) => { x.ok = !!o[k] && ad(o[k], 0) === x.se && ((!!ap[2 * k] && ad(ap[2 * k], 0) === CMKT) || (!!ap[2 * k + 1] && wd(ap[2 * k + 1], 0) === 1n)); const m = g[k], a = !!m && nw(m, 9) === 1; x.act = a; x.vw = a ? nw(m, 19) : 0; x.uw = a ? nw(m, 20) : 0; });
  }
  return out;
}
// mining status/weights for other-market asks (D52), same reads as readListings
async function readMine(M) {
  const n = M.length; if (!n) return;
  const o = await mc(M.map(x => [MINING, '0x10eafa00' + W(x.cp) + W(x.tid)]));
  const g = await mc(M.map((x, k) => [MINING, '0x0527edc2' + (o[k] ? o[k].slice(2) : W(0))]));
  M.forEach((x, k) => { const m = g[k], a = !!m && nw(m, 9) === 1; x.act = a; x.vw = a ? nw(m, 19) : 0; x.uw = a ? nw(m, 20) : 0; });
}
const readTu = async tag => nw(await rpc('eth_call', [{ to: MINING, data: '0x63967742' }, tag]), 0);
const readNext = async tag => nw(await rpc('eth_call', [{ to: CMKT, data: '0xaaccf1ec' }, tag]), 0);
const soldRec = (l, se) => ({ lid: Number(BigInt(l.topics[1])), b: parseInt(l.blockNumber, 16), tx: l.transactionHash, li: parseInt(l.logIndex, 16), by: tad(l.topics[2]), cp: tad(l.topics[3]), tid: wd(l.data, 0).toString(), v: Number(wd(l.data, 1) + wd(l.data, 2)) / 1e18, se: se || null, ts: l.blockTimestamp ? parseInt(l.blockTimestamp, 16) : null }); // ts from the log when the RPC gives it, else stampTrades

// ---- state ----
const rd = f => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch (e) { return null; } };
const wr = (f, o) => { fs.mkdirSync(DIR, { recursive: true }); const t = path.join(DIR, f + '.tmp'); fs.writeFileSync(t, JSON.stringify(o)); fs.renameSync(t, path.join(DIR, f)); };
let S = null; // {v,cursor,hash,ts,nextId,tu,listings{lid:rec},trades[],fullAt}
const LAG = require('perf_hooks').monitorEventLoopDelay({ resolution: 20 }); LAG.enable(); let lag0 = 0; setInterval(() => { lag0 = LAG.percentile(99); LAG.reset(); }, 60000).unref(); // load metric for /health (last ~1-2 min)
const meta = { startedAt: new Date().toISOString(), lastErr: null, lastErrAt: null, cycles: 0, rewinds: 0 };
const errTs = []; // ms of each error in the last 24 h (s74: count, not just the last one)
function noteErr(msg) { meta.lastErr = msg; meta.lastErrAt = new Date().toISOString(); errTs.push(Date.now()); while (errTs.length && errTs[0] < Date.now() - 864e5) errTs.shift(); }
const subs = new Set();
function emit(ev, data) { const s = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of subs) try { c.write(s); } catch (e) {} }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function stampTrades(T) { const bs = [...new Set(T.filter(t => !t.ts).map(t => t.b))]; const m = {}; await pool(bs, 4, async b => { m[b] = (await block(b)).ts; }); for (const t of T) if (!t.ts) t.ts = m[t.b]; }
// D3: real end buyer per sale. `by` = Sold.buyer topic = often the TapeOut router (a contract). buyer = last NFT Transfer.to for cp+tid in the tx, fallback tx.from; via = `by` when it differs (router).
async function enrichTrades(T) {
  const todo = T.filter(t => !t.buyer && (t.bx || 0) < 3); if (!todo.length) return; // bx = failed receipt tries, give up after 3
  const txs = [...new Set(todo.map(t => t.tx))].slice(0, 200), m = {}, tried = new Set(txs);
  await pool(txs, 4, async h => { try { const r = await rpc('eth_getTransactionReceipt', [h]); if (r && Array.isArray(r.logs)) m[h] = { logs: r.logs, from: String(r.from).toLowerCase() }; } catch (e) { noteErr('buyer enrich ' + String(e.message).slice(0, 100)); } });
  for (const t of todo) { const r = m[t.tx]; if (!r) { if (tried.has(t.tx)) t.bx = (t.bx || 0) + 1; continue; } let to = null;
    for (const l of r.logs) if (l.topics && l.topics[0] === T_TR && l.topics.length === 4 && String(l.address).toLowerCase() === t.cp && BigInt(l.topics[3]).toString() === t.tid) to = tad(l.topics[2]);
    t.buyer = to || r.from; t.bsrc = to ? 'transfer' : 'tx.from'; t.via = t.by !== t.buyer ? t.by : null; }
}
function prune() { const lim = (S.ts || Date.now() / 1e3) - TRADE_DAYS * 86400; S.trades = S.trades.filter(t => t.ts >= lim); }

async function bootstrap(tgt) {
  const nx = await readNext(hx(tgt)), ids = LITE ? [] : Array.from({ length: Math.max(0, nx - 1) }, (_, i) => i + 1), L = {};
  const span = Math.ceil(TRADE_DAYS * 86400 / BT * 1.1), se = {};
  const [rl, lg] = await Promise.all([readListings(ids, hx(tgt)), LITE ? [] : logs({ address: CMKT, topics: [[T_LI, T_SO]] }, Math.max(1, tgt - span), tgt)]);
  for (const [id, x] of Object.entries(rl)) if (x) L[id] = x;
  const T = [];
  for (const l of lg) { const id = Number(BigInt(l.topics[1])); if (l.topics[0] === T_LI) se[id] = tad(l.topics[2]); else T.push(soldRec(l, se[id] || null)); }
  const b = await block(tgt);
  const N = { v: 1, cursor: tgt, hash: b.hash, ts: b.ts, nextId: nx, tu: await readTu(hx(tgt)), listings: L, trades: [], fullAt: Date.now() };
  await stampTrades(T); await enrichTrades(T); N.trades = T.sort((x, y) => y.b - x.b || y.li - x.li);
  S = N; prune(); // S is set only when complete: /health and /listings stay 503 until boot is done
  wr('state.json', S);
  return { listings: Object.keys(L).length, trades: S.trades.length };
}

async function cycle() {
  const head = parseInt(await rpc('eth_blockNumber', []), 16), tgt = head - CONF;
  if (!S) { const r = await bootstrap(tgt); emit('snapshot', snapshot()); return { boot: r, block: tgt }; }
  if (S.hash) { const b = await block(S.cursor); if (b.hash !== S.hash) { // reorg: drop recent trades, rewind, re-read everything
    meta.rewinds++; S.trades = S.trades.filter(t => t.b <= S.cursor - REWIND); S.cursor -= REWIND; S.hash = null; S.fullAt = 0; FR.gen++; } }
  if (tgt <= S.cursor) return { idle: true, block: S.cursor };
  // state is read at tgt (recent): RPC nodes prune old state ('missing trie node'), so catching up after downtime must not eth_call at old blocks
  const from = S.cursor + 1, to = Math.min(tgt, from + MAX_STEP - 1), tag = hx(tgt);
  const [cl, tl, sl] = await Promise.all([LITE ? [] : logs({ address: CMKT, topics: [[T_LI, T_SO, T_DE, T_PC]] }, from, to), LITE ? [] : logs({ address: CPUS, topics: [T_TR] }, from, to),
    B.ok() ? logs({ address: B.SEAPORT, topics: [[B.T_OF, B.T_OC, B.T_CI]] }, from, to) : []]);
  const dirty = new Set(), nt = [], full = Date.now() - S.fullAt > FULL_S * 1000 && !FR.running; // the full re-read runs beside the poll (fullPass), never inside it
  for (const l of cl) { const id = Number(BigInt(l.topics[1])); dirty.add(id); if (l.topics[0] === T_SO) nt.push(soldRec(l, S.listings[id] && S.listings[id].se)); }
  if (tl.length) {
    const k = new Set(tl.filter(l => l.topics.length === 4).map(l => l.address.toLowerCase() + ':' + BigInt(l.topics[3])));
    for (const x of Object.values(S.listings)) if (k.has(x.cp + ':' + x.tid)) dirty.add(x.lid);
    for (const l of tl) if (l.topics.length === 4) poolNoteTx(l.address.toLowerCase(), tad(l.topics[2]), Number(BigInt(l.topics[3])));
  }
  const nx = await readNext(tag); if (!LITE) for (let i = S.nextId; i < nx; i++) dirty.add(i);
  const got = await readListings([...dirty], tag), up = [], rm = [];
  if (FR.running) for (const id of dirty) FR.touched.set(id, tgt); // newer than any chunk read earlier: fullPass must not overwrite these
  for (const [id, x] of Object.entries(got)) {
    const o = S.listings[id];
    if (!x) { if (o) { delete S.listings[id]; rm.push(Number(id)); } }
    else if (!o || !same(o, x)) { S.listings[id] = x; up.push(x); }
  }
  const b = await block(to);
  Object.assign(S, { cursor: to, hash: b.hash, ts: b.ts, nextId: Math.max(S.nextId, nx) });
  if (nt.length) { await stampTrades(nt); await enrichTrades(nt); const seen = new Set(S.trades.map(t => t.tx + ':' + t.li)); S.trades = nt.filter(t => !seen.has(t.tx + ':' + t.li)).sort((x, y) => y.b - x.b || y.li - x.li).concat(S.trades); }
  prune(); const bf = S.trades.some(t => !t.buyer && (t.bx || 0) < 3); if (bf) await enrichTrades(S.trades); // backfill trades saved before D3 / failed receipts
  if (up.length || rm.length || nt.length || bf) wr('state.json', S);
  if (full) fullPass().catch(e => { noteErr('full re-read: ' + String(e.message).slice(0, 160)); });
  emit('head', { block: S.cursor, ts: S.ts });
  const bx = B.ok() ? await B.onLogs(sl.sort((x, y) => parseInt(x.blockNumber, 16) - parseInt(y.blockNumber, 16) || parseInt(x.logIndex, 16) - parseInt(y.logIndex, 16))) : 0; // B.tick runs on its own timer (bidsLoop)
  if (up.length || rm.length || nt.length) emit('delta', { block: S.cursor, ts: S.ts, tu: S.tu, upserts: up.filter(x => CPUS.includes(x.cp)), removes: rm, trades: nt });
  return { block: to, head, up: up.length, rm: rm.length, trades: nt.length, full, bids: bx };
}

// Full re-read of every stored listing (catches changes that emit no event: mining state, owner, weights). Runs BESIDE the poll loop, in chunks of
// FULL_CHUNK ids with a yield and a short pause between chunks, so the head never falls behind (it used to block the cycle ~50 s and spike the event loop).
// Each chunk is read at the poll's current block; a result is applied only if the poll did not read the same listing at that block or later (FR.touched), so newer data never loses.
const FR = { running: false, gen: 0, touched: new Map(), lastMs: null }, FULL_CHUNK = Number(E.FULL_CHUNK || 300), FULL_PAUSE = Number(E.FULL_PAUSE_MS || 150);
const yieldLoop = () => new Promise(z => setImmediate(z));
async function fullPass(read = readListings, rtu = readTu) {
  if (!S || FR.running) return null;
  FR.running = true; FR.touched.clear(); const gen = ++FR.gen, t0 = Date.now(); let n = 0, ch = 0, upN = 0, rmN = 0;
  try {
    const ids = Object.keys(S.listings).map(Number);
    for (let i = 0; i < ids.length; i += FULL_CHUNK) {
      if (gen !== FR.gen) return null; // reorg / restart: a new pass will be scheduled
      const blk = S.cursor, got = await read(ids.slice(i, i + FULL_CHUNK), hx(blk));
      if (gen !== FR.gen) return null;
      const up = [], rm = [];
      for (const [id, x] of Object.entries(got)) {
        if ((FR.touched.get(Number(id)) || 0) >= blk) continue;
        const o = S.listings[id];
        if (!x) { if (o) { delete S.listings[id]; rm.push(Number(id)); } }
        else if (o && !same(o, x)) { S.listings[id] = x; up.push(x); } // o missing = removed meanwhile by the poll: leave it
      }
      n += Object.keys(got).length; ch++; upN += up.length; rmN += rm.length;
      if (up.length || rm.length) emit('delta', { block: S.cursor, ts: S.ts, tu: S.tu, upserts: up.filter(x => CPUS.includes(x.cp)), removes: rm, trades: [] });
      await yieldLoop(); await new Promise(z => setTimeout(z, FULL_PAUSE));
    }
    if (gen !== FR.gen) return null;
    S.tu = await rtu(hx(S.cursor)); S.fullAt = Date.now(); FR.lastMs = Date.now() - t0;
    wr('state.json', S);
    return { ids: n, chunks: ch, up: upN, rm: rmN, ms: FR.lastMs };
  } finally { FR.running = false; FR.touched.clear(); } // one pass at a time, so the aborted pass is always the one holding the flag
}

// ---- read models ----
function health() {
  const age = S ? Math.max(0, Math.round(Date.now() / 1e3 - S.ts)) : null;
  return { ok: !!S, version: VERSION, block: S ? S.cursor : null, ts: S ? S.ts : null, ageS: age, state: age == null ? 'stale' : age <= 20 ? 'live' : age <= 120 ? 'delayed' : 'stale',
    lastErr: meta.lastErr, lastErrAt: meta.lastErrAt, errs24h: errTs.filter(t => t > Date.now() - 864e5).length, lastOkAt: meta.lastOkAt || null, cycles: meta.cycles, rewinds: meta.rewinds, startedAt: meta.startedAt, clients: subs.size, ...(EXT ? EXT.info() : { extState: 'off' }), ...(AGG ? AGG.info() : {}), fullReadMs: FR.lastMs, fullReading: FR.running, rssMB: Math.round(process.memoryUsage().rss / 1048576), lagP99Ms: Math.round(Math.max(lag0, LAG.percentile(99)) / 1e6) };
}
const listings = (all = false) => Object.values(S.listings).filter(x => all || CPUS.includes(x.cp)).sort((x, y) => x.lid - y.lid);
function trades(hours) { const lim = S.ts - hours * 3600; return S.trades.filter(t => t.ts >= lim); }
function stats() {
  const t = trades(24), m = listings().filter(x => x.ok && x.act);
  return { block: S.cursor, ts: S.ts, sales24: t.length, vol24: +t.reduce((s, x) => s + x.v, 0).toFixed(6), listings: Object.keys(S.listings).length, miningListed: m.length, floor: m.length ? Math.min(...m.map(x => x.px)) : null };
}
const snapshot = () => ({ ...health(), tu: S.tu, items: listings(), trades: trades(24) });
let wc = { t: 0, v: null };
function watch() { if (Date.now() - wc.t > 10000) { let s = null; try { s = JSON.parse(fs.readFileSync(path.join(WATCH_DIR, 'status.json'), 'utf8')); } catch (e) {} wc = { t: Date.now(), v: s }; } return wc.v; }
// Remote flags can only DISABLE shipped features (kill switch), never load code.
function config() { const w = watch(); return { ...B.cfg(!!(w && w.paused)), pauseSigning: !!(w && w.paused), watch: w ? { paused: !!w.paused, reason: w.reason || null, checkedAt: w.checkedAt || null, feeBps: w.cmkt ? w.cmkt.feeBps : null } : null }; }

// ---- funnel counters per campaign slug (D45): counts only, no IP / wallet / cookie stored. GET /ev?s=<slug>&e=v|k|w|t (visit, check, wallet, tx), GET /funnel ----
const EVF = path.join(DIR, 'funnel.json'), EV = (() => { try { return JSON.parse(fs.readFileSync(EVF, 'utf8')); } catch (e) { return {}; } })(); let evDirty = false;
// per-day split (OwlGate D1): EVD[yyyymmdd][slug] = {v,w,b,g,..., r_n|r_d0|r_d1|r_w|r_m}; 60 days kept. e: g = Telegram bot link tap, b = buy/sweep tx sent; drop-offs: a = buy attempt (wallet connected), c = chain switch failed, n = not enough BNB, x = cancelled (confirm or wallet), f = wallet/tx error; after b: o = tx confirmed on-chain, z = reverted or not confirmed. r = returning bucket from the browser (no ID)
const EVDF = path.join(DIR, 'funnel-day.json'), EVD = (() => { try { return JSON.parse(fs.readFileSync(EVDF, 'utf8')); } catch (e) { return {}; } })();
const BOT_UA = /bot|crawl|spider|slurp|curl|wget|python|node|headless|go-http|axios|preview|lighthouse|scan/i;
const oldUa = ua => { const c = /Chrome\/(\d+)/.exec(ua), f = /Firefox\/(\d+)/.exec(ua), i = /iPhone OS (\d+)_/.exec(ua); return (c && +c[1] < 130) || (f && +f[1] < 128) || (i && +i[1] < 15); }; // s83: outdated browsers = scrapers (10 Nov log: Chrome 59-119, Firefox 109, iOS 10)
const evSave = (f, o) => { fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };
setInterval(() => { if (!evDirty) return; evDirty = false; try { fs.mkdirSync(DIR, { recursive: true }); evSave(EVF, EV); evSave(EVDF, EVD); } catch (e) {} }, 30000).unref();
function evCount(u, ua) {
  const s = String(u.searchParams.get('s') || 'direct'), e = u.searchParams.get('e'), rb = u.searchParams.get('r');
  if (!/^[a-z0-9_]{1,40}$/.test(s) || !/^[vkwtgbacnxfozym]$/.test(String(e)) || (rb && !/^(n|d0|d1|w|m)$/.test(rb))) return false;
  if (!ua || BOT_UA.test(ua) || oldUa(ua)) return true; // ack, never count bots
  if (EV[s] || Object.keys(EV).length < 500) { const r = EV[s] || (EV[s] = { v: 0, k: 0, w: 0, t: 0, first: Date.now() }); r[e] = (r[e] || 0) + 1; r.last = Date.now(); }
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, ''), D = EVD[d] || (EVD[d] = {});
  if (!EVD[d][s] && Object.keys(D).length >= 500) return true;
  const x = D[s] || (D[s] = {}); x[e] = (x[e] || 0) + 1; if (rb && e === 'v') x['r_' + rb] = (x['r_' + rb] || 0) + 1;
  for (const k of Object.keys(EVD).sort().slice(0, -60)) delete EVD[k];
  evDirty = true; return true;
}
// referral log (founder 2026-10-29): the site sends /ref?r=<referrer>&tx=<buy tx> after a buy/sweep; tools/ref-payout.js verifies on-chain and computes the payout
const REFF = path.join(DIR, 'refs.json'), REFS = (() => { try { return JSON.parse(fs.readFileSync(REFF, 'utf8')); } catch (e) { return []; } })(), REFT = new Set(REFS.map(x => x.tx));
setInterval(() => { if (!REFS.dirty) return; REFS.dirty = false; try { fs.mkdirSync(DIR, { recursive: true }); evSave(REFF, REFS); } catch (e) {} }, 30000).unref();
function refLog(u) {
  const r = String(u.searchParams.get('r') || '').toLowerCase(), tx = String(u.searchParams.get('tx') || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(r) || !/^0x[0-9a-f]{64}$/.test(tx)) return false;
  if (!REFT.has(tx) && REFS.length < 100000) { REFT.add(tx); REFS.push({ r, tx, t: Date.now() }); REFS.dirty = true; }
  return true;
}
let RST = null, RSTAT = 0; // ref-stats.json is written by tools/ref-pay.js (pm2 og-refpay); re-read at most once a minute
function refStats(u) {
  const r = String(u.searchParams.get('r') || '').toLowerCase(); if (!/^0x[0-9a-f]{40}$/.test(r)) return null;
  if (Date.now() - RSTAT > 60000) { RSTAT = Date.now(); try { RST = JSON.parse(fs.readFileSync(path.join(DIR, 'ref-stats.json'), 'utf8')); } catch (e) {} }
  const o = RST && RST.refs[r];
  return { wallet: r, buys: 0, earned: '0.0', paid: '0.0', pending: '0.0', rate: 20, partnerUntil: null, last: null, ...(o || {}), min: RST ? RST.min : '0.002', schedule: 'daily 00:00 UTC', checkedAt: RST ? RST.t : null };
}
// short referral codes (founder 2026-10-30): owlgate.xyz/?r=<code> instead of the full wallet; the code is derived from the wallet (same wallet = same code),
// stored once so the site can turn it back into the wallet. Payouts still key on the wallet; old ?r=0x… links keep working.
const RCF = path.join(DIR, 'refcodes.json'), RC = (() => { try { return JSON.parse(fs.readFileSync(RCF, 'utf8')); } catch (e) { return {}; } })(), RCA = new Map(Object.entries(RC).map(([c, a]) => [a, c]));
function refCode(u) {
  const a = String(u.searchParams.get('a') || '').toLowerCase(), c = String(u.searchParams.get('c') || '').toLowerCase();
  if (/^[a-z0-9]{6,12}$/.test(c)) return RC[c] ? { code: c, wallet: RC[c] } : null;
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  if (RCA.has(a)) return { code: RCA.get(a), wallet: a };
  if (RCA.size >= 200000) return null;
  const h = BigInt('0x' + require('crypto').createHash('sha256').update(a).digest('hex')).toString(36);
  let k = 6; while (RC[h.slice(0, k)]) k++; // collision: one char longer
  const code = h.slice(0, k); RC[code] = a; RCA.set(a, code);
  try { fs.mkdirSync(DIR, { recursive: true }); evSave(RCF, RC); } catch (e) {}
  return { code, wallet: a };
}
function funnel(u) { const day = String(u.searchParams.get('day') || ''), ks = Object.keys(EVD).sort(); const days = {}; for (const k of /^\d{8}$/.test(day) ? [day] : ks.slice(-14)) if (EVD[k]) days[k] = EVD[k]; return { slugs: EV, days }; }

// ---- /mm (s87): founder-only view of the og-mm dry-run. Fail closed: 503 without MM_KEY (>= 32 chars), 401 on a wrong Bearer key. Read-only.
function mmAuth(req) { const k = process.env.MM_KEY || '', a = String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''); if (k.length < 32) return 503; const x = Buffer.from(a), y = Buffer.from(k); return x.length === y.length && require('crypto').timingSafeEqual(x, y) ? 200 : 401; }
function mmData() {
  const dir = [process.env.MM_DIR, path.join(__dirname, 'mm-data'), path.join(__dirname, '../mm-data')].find(d => d && fs.existsSync(path.join(d, 'state.json'))); if (!dir) return null;
  const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), lf = path.join(dir, 'log.jsonl'); let log = [];
  try { const fd = fs.openSync(lf, 'r'), n = fs.fstatSync(fd).size, len = Math.min(n, 262144), b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, n - len); fs.closeSync(fd); log = b.toString('utf8').split('\n').slice(n > len ? 1 : 0).filter(Boolean).slice(-300).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); } catch (e) {}
  const today = new Date().toISOString().slice(0, 10); let bt = null; // s88: backtest-mm.js output, summary only (no trade lists)
  try { const b = JSON.parse(fs.readFileSync(path.join(dir, 'backtest.json'), 'utf8')); bt = { at: b.at, rule: b.rule, biases: b.biases, windows: b.windows.map(w => ({ name: w.name, note: w.note, from: w.from, to: w.to, miningSales: w.miningSales, results: w.results.map(({ trades, held, ...r }) => r) })) }; } catch (e) {}
  return { bt, now: new Date().toISOString(), mode: s.mode, params: s.params, startedAt: s.startedAt, cash: s.cash, inv: s.inv, closed: s.closed, spentToday: s.spent && s.spent[today] || 0, halted: s.halted, last: s.last, ticks: s.ticks,
    ageS: s.last && s.last.at ? Math.round((Date.now() - Date.parse(s.last.at)) / 1000) : null, notified: log.filter(e => e.ev === 'notified').map(e => e.t).slice(-5), notifyFail: log.filter(e => e.ev === 'notify-fail').slice(-5), log: log.reverse() };
}

// ---- HTTP ----
const hits = new Map(), perIp = new Map(), MAX_SSE = 1000, IP_SSE = 8, RATE = 600; // load-api.js: 500 users -> ~110 MB, p95 < 30 ms; RATE per IP/min sized for ~50 users behind one mobile NAT
const ipOf = req => { const r = req.socket.remoteAddress || ''; const f = req.headers['x-forwarded-for']; return (/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(r) && f) ? String(f).split(',')[0].trim() : r; };
function limited(ip) { const now = Date.now(), h = hits.get(ip) || { t: now, n: 0 }; if (now - h.t > 60000) { h.t = now; h.n = 0; } h.n++; hits.set(ip, h); return h.n > RATE; }
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now - h.t > 120000) hits.delete(k); }, 60000).unref();
function send(res, code, obj) {
  let body = JSON.stringify(obj); const gz = body.length > 1024 && /gzip/.test(String(res.req && res.req.headers['accept-encoding'] || ''));
  if (gz) body = zlib.gzipSync(body); // long RTT to the VPS: 67 KB listings -> ~10 KB
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'access-control-allow-origin': ALLOW_ORIGIN, vary: 'accept-encoding', ...(gz ? { 'content-encoding': 'gzip' } : {}), ...(S ? { 'x-as-of-block': String(S.cursor) } : {}) });
  res.end(body);
}
function sendPre(res, x) { // pre-serialized body + gzip (tsd-agg reader)
  const gz = /gzip/.test(String(res.req && res.req.headers['accept-encoding'] || ''));
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'access-control-allow-origin': ALLOW_ORIGIN, vary: 'accept-encoding', ...(gz ? { 'content-encoding': 'gzip' } : {}) });
  res.end(gz ? x.gz : x.body);
}
// ---- /fair (s66): fair price v2, same rule as the site's ref() and the bot: median of same CPU + same vw:uw sales (>=3) in the shortest
// window of 12 / 24 / 48 h / 7 d, else for one-kind power >10 the median BNB per power of such sales (>=5) x power. Sales = agg ci7d.
// ?cp=&vw=&uw= = one quote; no params = mining circuit-market listings with a fair price, deepest discount first (agents, llms.txt, Fair Price Board).
let FC = null;
const FWIN = [12, 24, 48, 168], fmed = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
function fairOf(j, cp, v, u) {
  if (!v && !u) return null;
  for (const h of FWIN) {
    const a = [], b = [];
    for (const x of j.S) {
      if (x.cp !== cp || (x.u === undefined && !x.w) || (j.block - x.b) * j.bt / 3600 > h) continue; const w = x.w || 0, uu = x.u || 0;
      if (w === v && uu === u) a.push(x.v); if (!uu && w > 10 && !u && v > 10) b.push(x.v / w); if (!w && uu > 10 && !v && u > 10) b.push(x.v / uu);
    }
    // s84: method tells which group `sales` counts (exact = same CPU + same V/U; per-power = all one-kind sales of this CPU with power >10, BNB per power x power)
    if (a.length >= 3) return { fair: +fmed(a).toFixed(5), sales: a.length, hours: h, method: 'exact' };
    if (b.length >= 5) return { fair: +(fmed(b) * (v || u)).toFixed(5), sales: b.length, hours: h, method: 'per-power' };
  }
  return null;
}
let SEATS = null; // s85: best-seat losses (tsd-seats.js)
const seatOut = s => ({ lost: true, at: new Date(s.t).toISOString(), task: s.task, taskName: s.name, powerBefore: s.vwBefore, powerNow: s.vwNow, dropPct: s.dropPct, tx: s.tx });
const fairJ = () => { const x = AGG && AGG.ci(); if (!x) return null; if (!FC || FC.m !== x.m) FC = { m: x.m, j: JSON.parse(x.body) }; return FC.j; };
function fair(u) {
  const j = fairJ(); if (!j) return null; const t = j.t;
  const rule = 'median BNB price of sales of the same CPU and same mining power in the last 12 h (or 24 h, 48 h, 7 d if fewer than 3 sales); estimate, not advice';
  const cp = String(u.searchParams.get('cp') || '').toLowerCase();
  if (cp) {
    const v = Number(u.searchParams.get('vw') || 0), w = Number(u.searchParams.get('uw') || 0);
    if (!/^0x[0-9a-f]{40}$/.test(cp) || !(v >= 0 && w >= 0 && v + w > 0 && v + w < 1e6)) return { code: 400, body: { error: 'need cp, vw and/or uw' } };
    return { code: 200, body: { ok: true, t, rule, cp, vw: v, uw: w, ...(fairOf(j, cp, v, w) || { fair: null }) } };
  }
  // s85: a rig that lost its best seat in the last 7 d is priced at its power after the loss (listing power can be up to 6 h old)
  const items = listings().filter(x => x.ok !== false && x.act && (x.vw || x.uw) && x.px > 0).map(x => { const s = SEATS && SEATS.of(x.cp, x.tid), lost = s && s.vwBefore != null && (x.vw || 0) > s.vwNow;
    const vw = lost ? s.vwNow : x.vw || 0, uw = lost ? s.uwNow : x.uw || 0, f = (vw || uw) && fairOf(j, x.cp, vw, uw);
    return f && { cp: x.cp, tid: x.tid, vw, uw, price: x.px, ...f, underFairPct: +((1 - x.px / f.fair) * 100).toFixed(1), ...(s ? { seat: seatOut(s) } : {}), buy: 'https://owlgate.xyz/#buy=' + x.tid + '&c=' + (x.cp === '0x1f5cb4aeae1807bf60c3b9c0d8adbcc14e91f12c' ? 1 : 0) }; })
    .filter(Boolean).sort((a, b) => b.underFairPct - a.underFairPct);
  return { code: 200, body: { ok: true, t, rule, chain: 'BNB Chain', currency: 'BNB', items } };
}
// ---- /mcp (s67): MCP server (Streamable HTTP, stateless, JSON responses) over /fair, for MCP directories and OKX.AI A2MCP. Read-only, free.
const MCP_VER = ['2025-06-18', '2025-03-26', '2024-11-05'], MCP_TOOLS = [{
  name: 'fair_price', title: 'TapeOut Rig Fair Price',
  description: 'Use when you want to know what a TapeOut rig is worth, or which listed rigs sit below their recent sales. Fair price of TapeOut rigs on BNB Chain: median BNB price of recent sales of the same CPU and mining power (12 h, else 24 h, 48 h, 7 d). With cp + vw/uw returns one quote; with no arguments returns rigs listed now with their fair price and discount vs fair, deepest discount first, each with a buy link on owlgate.xyz. A rig that lost its PoD best seat in the last 7 days carries `seat` (task, power before/now) and is priced at its power now. Estimate, not advice.',
  inputSchema: { type: 'object', properties: { cp: { type: 'string', description: 'CPU contract address (0x…), optional' }, vw: { type: 'number', description: 'V mining power, optional' }, uw: { type: 'number', description: 'U mining power, optional' }, limit: { type: 'number', description: 'Max listings when no cp is given (default 20, max 100)' } } },
  annotations: { readOnlyHint: true, openWorldHint: true }
}, { // s76: stricter view of fair_price for buyer agents: only rigs whose fair price rests on >=5 sales, with a UTC timestamp per answer
  name: 'deals', title: 'TapeOut Rigs Listed Below Fair Price',
  description: 'Use when you want a shortlist of TapeOut rigs to consider buying, before calling buy. TapeOut mining rigs on BNB Chain listed now below their fair price (median BNB price of recent sales of the same CPU and mining power), only where the fair price rests on at least 3 sales (raise minSales for stricter results; every item shows its sales count). Each item: price, fair, sales, hours, underFairPct and a buy link on owlgate.xyz (the buyer signs in their own wallet; OwlGate adds a 1% fee, 0.8% for subscribers; the exact fee is in the buy tx). Deepest discount first. Estimate, not advice; listings can sell at any time.',
  inputSchema: { type: 'object', properties: { minDiscountPct: { type: 'number', description: 'Minimum % below fair (default 5)' }, minSales: { type: 'number', description: 'Minimum sales behind the fair price (default 3, lowest allowed 3)' }, limit: { type: 'number', description: 'Max items (default 10, max 50)' } } },
  annotations: { readOnlyHint: true, openWorldHint: true }
}, { // s77 (D1, topic 07): deals -> buy -> the agent signs with its own wallet. Wraps GET /bsc/tx/buy; OwlGate never signs or holds funds
  name: 'buy', title: 'Buy a TapeOut Rig (unsigned tx)',
  description: 'Unsigned transaction to buy one TapeOut rig listed on BNB Chain through the OwlGate router (price + OwlGate fee: 1% standard, 0.8% for subscribers, read from the router for `from`), dry-run from `from`. Use cp + tid from a deals or fair_price item. Returns steps for the buyer to sign and send with their own wallet; OwlGate never signs or holds funds.',
  inputSchema: { type: 'object', properties: { from: { type: 'string', description: 'Buyer wallet address (0x…)' }, cp: { type: 'string', description: 'CPU contract address of the rig (0x…)' }, tid: { type: 'string', description: 'Rig token id' } }, required: ['from', 'cp', 'tid'] },
  annotations: { readOnlyHint: true, openWorldHint: true }
}, { // s77 (D2): X Layer voucher market read, wraps GET /xl/market
  name: 'xl_market', title: 'TapeOut Rig Voucher Market (X Layer)',
  description: 'TapeOut Rig Bridge vouchers on X Layer (chain 196): each voucher with mining power, BEM/day, holder, open asks and offers (OKB), plus the best voucher by BEM/day. Read-only.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, openWorldHint: true }
}, { // s77 (D2): wraps GET /xl/order/build
  name: 'xl_build_order', title: 'Build an X Layer Voucher Order (unsigned)',
  description: 'Unsigned steps to place an order on the X Layer voucher market (Seaport): kind list (sell one voucher you hold, price in OKB), offer (bid on one voucher, paid in WOKB) or coll (bid on any voucher). The seller pays a 0.75% OwlGate fee on fill. Steps: approve/wrap if needed (send), sign typed data (free), then publish with xl_post_order (pass body.order and the signature). The wallet signs itself; OwlGate never holds funds.',
  inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['list', 'offer', 'coll'] }, from: { type: 'string', description: 'Wallet address (0x…)' }, v: { type: 'string', description: 'Voucher id (not needed for coll)' }, price: { type: 'string', description: 'Price in OKB, 0.01 to 500' }, days: { type: 'number', enum: [1, 3, 7], description: 'Order lifetime in days (default 1)' } }, required: ['kind', 'from', 'price'] },
  annotations: { readOnlyHint: true, openWorldHint: true }
}, { // s81 (D64): take an order on X Layer. side buy wraps GET /xl/tx/buy (pay an ask in OKB), side sell wraps GET /xl/tx/sell (accept a WOKB offer on a voucher you hold)
  name: 'xl_fill', title: 'Fill an X Layer Voucher Order (unsigned)',
  description: 'Unsigned steps to take an open order on the X Layer voucher market (Seaport, chain 196). side buy: pay a listing (ask.hash from xl_market) in OKB. side sell: accept an offer on a voucher you hold (v = voucher id; hash optional, default = best open offer or collection offer). The seller pays the 0.75% OwlGate fee out of the price. Dry-run from `from`; the wallet signs and sends itself, OwlGate never holds funds.',
  inputSchema: { type: 'object', properties: { side: { type: 'string', enum: ['buy', 'sell'] }, from: { type: 'string', description: 'Wallet address (0x…)' }, hash: { type: 'string', description: 'Order hash (ask.hash for buy; offer or collection offer hash for sell, optional)' }, v: { type: 'string', description: 'Voucher id you hold (sell only)' } }, required: ['side', 'from'] },
  annotations: { readOnlyHint: true, openWorldHint: true }
}, { // s81 (D64): the post step of xl_build_order, so an MCP-only agent can publish; same POST /bids checks (signature, funds, approval, kill switch)
  name: 'xl_post_order', title: 'Publish a Signed X Layer Order',
  description: 'Publish an order you built with xl_build_order and signed (EIP-712 typed data, free, no gas) to the OwlGate book on X Layer: pass the order object from the post step and your signature. OwlGate checks the signature, funds and approval before it goes live. Returns the order hash (use it with xl_cancel).',
  inputSchema: { type: 'object', properties: { order: { type: 'object', description: 'body.order from the xl_build_order post step' }, signature: { type: 'string', description: 'Signature from the sign step (0x…)' } }, required: ['order', 'signature'] },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
}, { // s81 (D64): wraps GET /xl/tx/cancel
  name: 'xl_cancel', title: 'Cancel X Layer Voucher Orders (unsigned)',
  description: 'Unsigned step to cancel one of your open orders on the X Layer voucher market (hash), or all of them at once (all = true, Seaport incrementCounter). The wallet signs and sends itself.',
  inputSchema: { type: 'object', properties: { from: { type: 'string', description: 'Wallet address (0x…)' }, hash: { type: 'string', description: 'Order hash to cancel' }, all: { type: 'boolean', description: 'Cancel every open order of this wallet' } }, required: ['from'] },
  annotations: { readOnlyHint: true, openWorldHint: true }
}];
// MCP wrappers over the agent gates: run the GET route with a capturing send, no new trade logic
const GATE = { buy: ['/bsc/tx/buy', ['from', 'cp', 'tid']], xl_market: ['/xl/market', []], xl_build_order: ['/xl/order/build', ['kind', 'from', 'v', 'price', 'days']],
  xl_fill: [a => a.side === 'sell' ? '/xl/tx/sell' : a.side === 'buy' ? '/xl/tx/buy' : null, ['from', 'hash', 'v']], xl_cancel: ['/xl/tx/cancel', ['from', 'hash', 'all']] };
function gate(name, a) {
  const [g, keys] = GATE[name], p = typeof g === 'function' ? g(a) : g;
  if (!p) return Promise.resolve([400, { error: 'side must be buy or sell' }]);
  const u = new URL('http://x' + p);
  for (const k of keys) if (a[k] != null && a[k] !== '' && a[k] !== false) u.searchParams.set(k, a[k] === true ? '1' : String(a[k]));
  return new Promise(resolve => { const fn = p.startsWith('/bsc/') ? agentBsc() : agent().route; if (!fn(p, u, null, (_r, c, b) => resolve([c, b]))) resolve([404, { error: 'not found' }]); });
}
function deals(a) {
  const r = S && fair(new URL('http://x/fair'));
  if (!r || r.code !== 200) return null;
  const d = Math.max(0, Number(a.minDiscountPct) || 5), s = Math.max(3, Number(a.minSales) || 3), n = Math.min(50, Math.max(1, Number(a.limit) || 10));
  const items = r.body.items.filter(x => x.sales >= s && x.underFairPct >= d).slice(0, n);
  return { ok: true, asOf: new Date(r.body.t || Date.now()).toISOString(), rule: r.body.rule + '; only fair prices from >=' + s + ' sales', chain: 'BNB Chain', currency: 'BNB', fee: '1% added by OwlGate on buy (0.8% for subscribers)', minDiscountPct: d, items };
}
// s84 (D-HACK1): MCP-only next-step hints on input errors; HTTP routes and their error strings stay unchanged
const HINT = { 'unknown listing': 'Pass ask.hash from xl_market. If xl_market shows no asks, bid instead: xl_build_order kind offer (one voucher) or coll (any voucher).',
  shape: 'order must be body.order from the xl_build_order post step, unchanged, and signature the 0x signature (65 bytes) of its typed data.',
  'not listed on the circuit market': 'Use cp + tid from a deals or fair_price item; listings sell fast, call deals again.',
  'from does not hold this voucher': 'side sell needs a voucher id held by from (see holder in xl_market).',
  'need from, cp (official TapeOut or Behemoth processor) and tid': 'from = the buying wallet (0x address on BNB Chain); cp + tid from a deals or fair_price item.' }; // s86
const hint = b => (b && typeof b === 'object' && HINT[b.error] && !b.hint ? { ...b, hint: HINT[b.error] } : b);
// xl_post_order: replay the MCP args as a POST /bids body through the normal bids route (one code path for site, HTTP agents and MCP agents)
function postOrder(a, ip) {
  if (!a.order || typeof a.order !== 'object' || typeof a.signature !== 'string') return Promise.resolve([400, { error: 'order and signature required' }]);
  const w = watch(); return B.post({ order: a.order, signature: a.signature, chain: 196 }, ip, !!(w && w.paused));
}
// s81 (D65): MCP usage per UTC day, counts only (D45: no IP / wallet). MCU[yyyymmdd] = { init: {clientName: n}, tools: {tool: {n, err}} }; GET /mcp/stats; 60 days kept
const MCF = path.join(DIR, 'mcp-day.json'), MCU = (() => { try { return JSON.parse(fs.readFileSync(MCF, 'utf8')); } catch (e) { return {}; } })(); let mcDirty = false;
setInterval(() => { if (!mcDirty) return; mcDirty = false; try { fs.mkdirSync(DIR, { recursive: true }); evSave(MCF, MCU); } catch (e) {} }, 30000).unref();
// s86 (D4 metric): session id issued on initialize -> client name, in memory only (no IP / wallet). Lets a tools/call count against its client.
const MSES = new Map(), MSES_MAX = 5000, OURS = /^(og-|dist-health|pe-health)/i;
const mcpCli = m => String((m.params && m.params.clientInfo && m.params.clientInfo.name) || 'unknown').replace(/[^\w.\- ]/g, '').slice(0, 40) || 'unknown';
function mcpSid(c) { const s = require('crypto').randomBytes(16).toString('hex'); MSES.set(s, c); if (MSES.size > MSES_MAX) MSES.delete(MSES.keys().next().value); return s; }
function errClass(r) { // short error kind, addresses and numbers stripped (D45)
  if (!r) return 'none'; if (r.error) return 'rpc ' + r.error.code; const t = r.result && r.result.content && r.result.content[0] && r.result.content[0].text || '';
  let s = t; try { const b = JSON.parse(t); s = b.error || b.message || (b.blockers && b.blockers[0]) || t; } catch (e) {}
  return String(s).replace(/0x[0-9a-f]+/gi, '0x…').replace(/\d+(\.\d+)?/g, 'N').replace(/[^\w.:… -]/g, '').slice(0, 60) || 'empty'; }
function mcpCount(m, r, cli) {
  if (!m || (m.method !== 'initialize' && m.method !== 'tools/call')) return;
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, ''), d = MCU[day] = MCU[day] || { init: {}, tools: {} }, pr = m.params || {};
  if (m.method === 'initialize') { const c = mcpCli(m); if (Object.keys(d.init).length < 200 || d.init[c]) d.init[c] = (d.init[c] || 0) + 1; }
  else { const known = MCP_TOOLS.some(x => x.name === pr.name), t = known ? pr.name : 'unknown', o = d.tools[t] = d.tools[t] || { n: 0, err: 0 }, bad = !r || r.error || (r.result && r.result.isError); o.n++; if (bad) o.err++;
    const c = cli || '(no-session)', cc = d.calls = d.calls || {}; if (Object.keys(cc).length < 200 || cc[c]) { const x = cc[c] = cc[c] || {}; x[t] = (x[t] || 0) + 1; }
    if (bad && known) { const ec = d.errc = d.errc || {}, e = ec[t] = ec[t] || {}, k = errClass(r); if (Object.keys(e).length < 20 || e[k]) e[k] = (e[k] || 0) + 1; }
    if (!known) { const un = d.unknown = d.unknown || {}, nm = String(pr.name == null ? '(none)' : pr.name).replace(/[^\w.:\/ -]/g, '?').slice(0, 40) || '(empty)'; if (Object.keys(un).length < 50 || un[nm]) un[nm] = (un[nm] || 0) + 1; } } // s80 D2: names of rejected tools, counts only (cap 50 names/day)
  const ks = Object.keys(MCU).sort(); while (ks.length > 60) delete MCU[ks.shift()]; mcDirty = true;
}
function mcpStats(u) { const n = Math.min(60, Math.max(1, Number(u.searchParams.get('days')) || 14)), ks = Object.keys(MCU).sort().slice(-n), days = {}; for (const k of ks) days[k] = MCU[k];
  const tot = { init: {}, tools: {}, unknown: {} }; for (const k of ks) { for (const [c, v] of Object.entries(MCU[k].unknown || {})) tot.unknown[c] = (tot.unknown[c] || 0) + v; for (const [c, v] of Object.entries(MCU[k].init)) tot.init[c] = (tot.init[c] || 0) + v; for (const [t, v] of Object.entries(MCU[k].tools)) { const o = tot.tools[t] = tot.tools[t] || { n: 0, err: 0 }; o.n += v.n; o.err += v.err; } }
  const real = {}; for (const k of ks.slice(-7)) for (const [c, x] of Object.entries(MCU[k].calls || {})) { if (OURS.test(c)) continue; for (const [t, v] of Object.entries(x)) if (t !== 'unknown') { const o = real[c] = real[c] || {}; o[t] = (o[t] || 0) + v; } }
  return { ok: true, note: 'counts only, UTC days; init = initialize calls per clientInfo.name (host), tools = tools/call per tool, unknown = tool names we rejected (not in tools/list); calls = tools/call per client (via mcp-session-id, from s86); errc = error kind per tool; real7d = non-ours clients with >=1 real tools/call in the last 7 days (stop rule: <3/week by 30 Nov)', days: n, real7d: { n: Object.keys(real).length, clients: real }, total: tot, byDay: days }; }
function mcpCall(m, ip = '') {
  const id = m.id, ok = result => ({ jsonrpc: '2.0', id, result }), err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } }), pr = m.params || {};
  if (m.method === 'initialize') return ok({ protocolVersion: MCP_VER.includes(pr.protocolVersion) ? pr.protocolVersion : MCP_VER[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'owlgate', title: 'OwlGate', version: VERSION }, instructions: 'Fair prices for TapeOut rigs. Call deals for rigs listed below fair price (fair from >=3 sales, with buy links); fair_price for one quote or the full list; buy for the unsigned BNB Chain buy tx of one rig. X Layer vouchers: xl_market to read; xl_build_order to list or bid (unsigned, the wallet signs), then xl_post_order to publish it; xl_fill to buy an ask or accept an offer; xl_cancel to cancel.' });
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') return ok({ tools: MCP_TOOLS });
  if (m.method === 'prompts/list') return ok({ prompts: [] }); if (m.method === 'resources/list') return ok({ resources: [] }); if (m.method === 'resources/templates/list') return ok({ resourceTemplates: [] }); // s81 F3: some clients probe these on connect
  if (m.method === 'tools/call') {
    const a = pr.arguments || {};
    if (pr.name === 'xl_post_order') return postOrder(a, ip).then(([c, b]) => (b = hint(b), ok({ content: [{ type: 'text', text: JSON.stringify(b) }], structuredContent: b, ...(c < 300 ? {} : { isError: true }) })), () => ok({ content: [{ type: 'text', text: 'post failed' }], isError: true }));
    if (GATE[pr.name]) return gate(pr.name, a).then(([c, b]) => { const lo = pr.name === 'buy' && c !== 200 && b && /insufficient funds/.test(b.detail || '') && /have (\d+) want (\d+)/.exec(b.detail); // empty wallet = a normal answer for agents, not a tool error (OKX.AI A2MCP verify)
      if (lo) { const h = Number(lo[1]) / 1e18, w = Number(lo[2]) / 1e18; b = { ready: false, from: a.from, cp: a.cp, tid: a.tid, blockers: [`Wallet has ${h.toFixed(5)} BNB, needs ${w.toFixed(5)} BNB (price + OwlGate fee + gas). Top up, or call deals for a cheaper rig.`] }; c = 200; } else if (c !== 200) b = hint(b);
      else if ((pr.name === 'xl_cancel' || pr.name === 'xl_fill') && a.hash && B.soon) B.soon(a.hash); // s84: book follows the agent's tx without waiting for REVAL
      return ok({ content: [{ type: 'text', text: JSON.stringify(b) }], structuredContent: b, ...(c === 200 ? {} : { isError: true }) }); }, e => ok({ content: [{ type: 'text', text: 'chain read failed' }], isError: true }));
    if (pr.name === 'deals') { const b = deals(a); return b ? ok({ content: [{ type: 'text', text: JSON.stringify(b) }], structuredContent: b }) : ok({ content: [{ type: 'text', text: 'sales not ready, try again' }], isError: true }); }
    if (pr.name !== 'fair_price') return err(-32602, 'unknown tool');
    const u = new URL('http://x/fair');
    for (const k of ['cp', 'vw', 'uw']) if (a[k] != null && a[k] !== '') u.searchParams.set(k, String(a[k]));
    const r = S && fair(u);
    if (!r || r.code !== 200) return ok({ content: [{ type: 'text', text: r ? r.body.error : 'sales not ready, try again' }], isError: true });
    const body = r.body.items ? { ...r.body, items: r.body.items.slice(0, Math.min(100, Math.max(1, Number(a.limit) || 20))) } : r.body;
    return ok({ content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body });
  }
  return id == null ? null : err(-32601, 'method not found');
}
function mcp(req, res) {
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST', 'access-control-allow-origin': ALLOW_ORIGIN }); return res.end(); } // stateless: no GET stream
  let n = 0; const chunks = [];
  req.on('data', c => { n += c.length; if (n > 65536) { req.destroy(); return; } chunks.push(c); });
  req.on('end', () => {
    let m; try { m = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    if (Array.isArray(m) && m.length > 10) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batch too large' } }); // s77: tools now hit the chain
    const hs = String(req.headers['mcp-session-id'] || '').slice(0, 64); let cli = MSES.get(hs) || null;
    // s88 D-MCPATTR: no session -> product name of the User-Agent only (no version, no IP); unknown session id (e.g. after restart) -> (expired-session)
    if (!cli) { const ua = /^[A-Za-z][\w.\-]{0,29}/.exec(String(req.headers['user-agent'] || '')); cli = hs ? '(expired-session)' : ua ? 'ua:' + ua[0] : null; }
    const ini = (Array.isArray(m) ? m : [m]).find(x => x && x.method === 'initialize'); if (ini) { cli = mcpCli(ini); res.setHeader('mcp-session-id', mcpSid(cli)); }
    Promise.all((Array.isArray(m) ? m : [m]).map(x => x && typeof x === 'object' ? Promise.resolve(mcpCall(x, ipOf(req))).then(r => { try { mcpCount(x, r, cli); } catch (e) {} return r; }) : { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } })).then(o => {
      const out = o.filter(Boolean);
      if (!out.length) { res.writeHead(202, { 'access-control-allow-origin': ALLOW_ORIGIN }); return res.end(); } // notifications only
      send(res, 200, Array.isArray(m) ? out : out[0]);
    });
  });
}
// ---- /rig?a=<wallet> (D53, bot "My Rigs"): official-processor circuits a wallet owns, with mining state, pending BEM now and 1 / 7 / 14 days ago.
// Owner list from the tsd-agg owner index, then verified on chain (ownerOf) and read through Multicall3. 60 s cache per wallet, max 3 at once, max 60 circuits.
const RIG = { c: new Map(), cz: new Map(), cp: new Map(), busy: 0, bt: null }, RIG_MAX = 60;
function rigCl(addr, head, bt) { // Claim events (topic2 = claimer) -> BEM claimed in the last 1 d / 7 d / the 7 d before. tapeout.net/rpc allows 50,000 blocks per read
  if (RIG.cp.has(addr)) return RIG.cp.get(addr); if (RIG.cp.size >= 3) return Promise.resolve(null);
  const from = head - Math.round(14 * 86400 / bt) - 10, F = { address: MINING, topics: [T_CL, null, '0x' + W(BigInt(addr))] };
  const p = (async () => {
    let L; try { L = await logs(F, from, head, 49000); } catch (e) { await new Promise(z => setTimeout(z, 2000)); L = await logs(F, from, head, 49000); } // 'limit exceeded' is often a rate limit: one retry
    const z = { d1: 0, d7: 0, p7: 0, n: L.length };
    for (const l of L) { const ago = (head - parseInt(l.blockNumber, 16)) * bt, v = Number(BigInt(l.data.slice(0, 66))) / 1e8; if (ago < 86400) z.d1 += v; if (ago < 7 * 86400) z.d7 += v; else if (ago < 14 * 86400) z.p7 += v; }
    RIG.cz.set(addr, { at: Date.now(), z }); if (RIG.cz.size > 300) RIG.cz.delete(RIG.cz.keys().next().value); return z;
  })().catch(e => { console.error('rig claims', e.message); return null; }).finally(() => RIG.cp.delete(addr));
  RIG.cp.set(addr, p); return p;
}
async function rigBt() { // fresh head block + seconds per block (from the last 2000 blocks, cached 10 min)
  const h = S && S.ts && S.cursor > 1e6 && Date.now() / 1000 - S.ts < 20 ? S.cursor : parseInt(await rpc('eth_blockNumber', []), 16); // the live indexer head saves one RPC round trip
  if (!RIG.bt || Date.now() - RIG.bt.at > 6e5) { const a = await block(h), b = await block(h - 2000); RIG.bt = { at: Date.now(), bt: (a.ts - b.ts) / 2000 }; }
  return { n: h, bt: RIG.bt.bt };
}
async function rig(addr) {
  const ix = AGG && AGG.own ? AGG.own(addr) : null; if (!ix) return { code: 503, body: { error: 'owner index not ready' } };
  const c = RIG.c.get(addr); if (c && Date.now() - c.at < 60000) return { code: 200, body: c.j };
  if (RIG.busy >= 3) return { code: 503, body: { error: 'busy' } };
  RIG.busy++;
  try {
    const all = ix.items.map(([ci, id, st]) => ({ cp: ix.cs[ci], id, st })).filter(x => MINERS.includes(x.cp)).sort((a, b) => (b.st === 1) - (a.st === 1) || a.id - b.id), capped = all.length > RIG_MAX, L = all.slice(0, RIG_MAX);
    const bt = await rigBt(), head = bt.n, tg = d => '0x' + (head - Math.round(d * 86400 / bt.bt)).toString(16), out = { ok: true, t: Date.now(), block: head, bt: bt.bt, capped, n: all.length, items: [] };
    if (L.length) {
      const r = await mc(L.flatMap(x => [[x.cp, '0x6352211e' + W(x.id)], [MINING, '0x10eafa00' + W(x.cp) + W(x.id)]])), own = [];
      L.forEach((x, k) => { const o = r[2 * k], key = r[2 * k + 1]; if (o && key && ad(o, 0) === addr) own.push({ ...x, key }); });
      const q = tag => mc(own.map(x => [MINING, '0x1808eeb8' + x.key.slice(2)]), tag).catch(() => own.map(() => null));
      const [g, p0, p1, p7, p14] = await Promise.all([mc(own.map(x => [MINING, '0x0527edc2' + x.key.slice(2)])), q('latest'), q(tg(1)), q(tg(7)), q(tg(14))]);
      const bem = h => h ? Number(BigInt('0x' + h.slice(2, 66))) / 1e8 : null, nwd = (h, i) => h && h.length >= 2 + 64 * (i + 1) ? Number(BigInt('0x' + h.substr(2 + i * 64, 64))) : 0;
      // BEM claimed by this wallet in the last 1 d / 7 d / the 7 d before (Claim event, topic2 = claimer), so "earned" = change of pending + claimed in the window. null = log read failed
      // claims of the last 14 d: ~2.7 M blocks at 0.45 s, 55 log reads. Run in the background (one per wallet, max 3 at once) and wait at most 1.5 s;
      // if it is not done, answer with the last good totals (<10 min) or null; the site re-asks after 12 s and gets the finished totals from RIG.cz
      const cz = RIG.cz.get(addr);
      if (cz && Date.now() - cz.at < 60000) out.claimed = cz.z;
      else {
        const z = await Promise.race([rigCl(addr, head, bt.bt), new Promise(r => setTimeout(() => r(undefined), 1500))]);
        if (z) out.claimed = z; else { const o = RIG.c.get(addr), oz = RIG.cz.get(addr); out.claimed = oz && Date.now() - oz.at < 6e5 ? oz.z : o && o.j.claimed && Date.now() - o.at < 6e5 ? o.j.claimed : null; }
      }
      own.forEach((x, k) => { if (!g[k]) return; out.items.push({ cp: x.cp, id: x.id, st: nwd(g[k], 9), vw: nwd(g[k], 19), uw: nwd(g[k], 20), pend: bem(p0[k]), p1: bem(p1[k]), p7: bem(p7[k]), p14: bem(p14[k]) }); });
    }
    if (RIG.c.size > 200) RIG.c.delete(RIG.c.keys().next().value);
    const full = out.claimed && out.items.every(x => x.pend != null && x.p1 != null && x.p7 != null); // an incomplete read (RPC hiccup) is cached for 10 s only, so the next load retries
    RIG.c.set(addr, { at: full ? Date.now() : Date.now() - 50000, j: out }); return { code: 200, body: out };
  } finally { RIG.busy--; }
}
// ---- /pool (s98): Official Pool + auto-discovered TapeMine vaults (single endpoint, 60 s cache).
// Discovers new TapeMine vaults on-chain via: (1) live ERC-721 Transfer recipients in cycle(), (2) AGG owner index, (3) ERC-1155 outflows from POOL.
// Verified by TapeMine vault bytecode getters: 0x662fac39 === MINING, 0x8765cf7b === BEM, 0x3af48ce9 === TM_OP.
const POOL_ADDR = '0x8232b40d5b375db47504e56082b11d8d016b22bb', BEM_ADDR = '0x5ce033b2bfca3af30b3e8c8457deaf776a8b695a',
  TM_OP = '0x571d447f4f24688ec35ccf07f1d6993655f6af15',
  PTR_1155 = ['0xcc42ba5de07f01b472a5b14cf45abcca79eb8087', '0xe2dfd802081c7a05341e20b6582b04b908e8550c'],
  T1155 = ['0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62', '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb'];
const POOL_SEED = new Map([
  ['0xa9f011803221e033e102d314d4d71d72716a5df0', 'R1 Optimal'],
  ['0xd02c0b8d727c12e16e7e8f6525b8dd1fed08976a', 'R1 Regular'],
  ['0x4b2aff95e580f5f168f138c1f55753327238ce71', 'R2P1 Optimal'],
  ['0xdb746fe98807815fca1bf24f4af14a6d744afda7', 'R2P2 Optimal']
]);
const PVF = path.join(DIR, 'pool-vaults.json');
const PV_MAP = new Map(), PV_SEEN = new Set([ZERO, POOL_ADDR]), PV_CAND = new Set(), PV_LIVE = new Map();
for (const [a, label] of POOL_SEED) { PV_MAP.set(a, { address: a, label, auto: false, discoveredAt: 0 }); PV_SEEN.add(a); }
try {
  const saved = JSON.parse(fs.readFileSync(PVF, 'utf8'));
  if (Array.isArray(saved)) for (const v of saved) if (v && /^0x[0-9a-f]{40}$/.test(v.address)) {
    const a = v.address.toLowerCase();
    if (!PV_MAP.has(a)) PV_MAP.set(a, { ...v, address: a }); else Object.assign(PV_MAP.get(a), v, { label: POOL_SEED.get(a) || v.label, auto: !POOL_SEED.has(a) });
    PV_SEEN.add(a);
  }
} catch (e) {}
function pvSave() { try { fs.mkdirSync(DIR, { recursive: true }); evSave(PVF, [...PV_MAP.values()]); } catch (e) {} }
function poolNoteTx(cp, to, id) {
  if (!to || to === ZERO || !MINERS.includes(cp)) return;
  if (!PV_SEEN.has(to) && PV_CAND.size < 2000) PV_CAND.add(to);
  if (to === POOL_ADDR || PV_MAP.has(to) || PV_CAND.has(to)) {
    let m = PV_LIVE.get(to); if (!m) { if (PV_LIVE.size > 500) PV_LIVE.delete(PV_LIVE.keys().next().value); m = new Map(); PV_LIVE.set(to, m); }
    m.set(cp + ':' + id, { cp, id });
  }
}
async function hydrateVaultMeta(addrs) {
  if (!addrs.length) return;
  const r = await mc(addrs.flatMap(a => [[a, '0x99b88eaa'], [a, '0x5292c41b'], [a, '0x26d122d3']]));
  let ch = false;
  addrs.forEach((a, i) => {
    const v = PV_MAP.get(a); if (!v) return;
    const cpu = r[3 * i] ? ad(r[3 * i], 0) : null, nand = r[3 * i + 1] ? ad(r[3 * i + 1], 0) : null, latch = r[3 * i + 2] ? ad(r[3 * i + 2], 0) : null;
    if (cpu && cpu !== ZERO) { v.cpu = cpu; ch = true; }
    if (nand && nand !== ZERO) { v.nandToken = nand; ch = true; }
    if (latch && latch !== ZERO) { v.latchToken = latch; ch = true; }
  });
  if (ch) pvSave();
}
async function probeVaults(list) {
  const todo = [];
  for (const raw of list) {
    const a = String(raw || '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(a) || PV_SEEN.has(a)) continue;
    if (PV_SEEN.size > 50000) { PV_SEEN.clear(); PV_SEEN.add(ZERO); PV_SEEN.add(POOL_ADDR); for (const k of PV_MAP.keys()) PV_SEEN.add(k); }
    PV_SEEN.add(a); todo.push(a);
  }
  if (!todo.length) return [];
  const r = await mc(todo.flatMap(a => [[a, '0x662fac39'], [a, '0x8765cf7b'], [a, '0x3af48ce9']]));
  const found = [];
  todo.forEach((a, i) => {
    if (r[3 * i] && ad(r[3 * i], 0) === MINING && r[3 * i + 1] && ad(r[3 * i + 1], 0) === BEM_ADDR && r[3 * i + 2] && ad(r[3 * i + 2], 0) === TM_OP) {
      const label = POOL_SEED.get(a) || ('Vault ' + a.slice(0, 6) + '…' + a.slice(-4));
      PV_MAP.set(a, { address: a, label, auto: !POOL_SEED.has(a), discoveredAt: Date.now() });
      found.push(a);
      console.log(new Date().toISOString(), '[pool] discovered TapeMine vault', a, label);
    }
  });
  if (found.length) await hydrateVaultMeta(found);
  return found;
}
const PL = { c: null, p: null, outAt: 0 };
async function poolData() {
  if (PL.c && Date.now() - PL.c.at < 60000) return PL.c.j;
  if (PL.p) return PL.p;
  PL.p = (async () => {
    const bt = await rigBt(), head = bt.n;
    const needMeta = [...PV_MAP.values()].filter(v => !v.cpu || !v.nandToken).map(v => v.address);
    if (needMeta.length) await hydrateVaultMeta(needMeta).catch(() => {});
    // Gather candidates: (1) live transfer recipients, (2) AGG owners, (3) recent ERC-1155 outflows from POOL
    const cand = [...PV_CAND]; PV_CAND.clear();
    if (AGG && AGG.owners) {
      const ow = AGG.owners();
      if (ow) { let added = 0; for (const a of ow) { if (!PV_SEEN.has(a)) { cand.push(a); if (++added >= 150) break; } } }
    }
    if (Date.now() - PL.outAt > 300000) {
      PL.outAt = Date.now();
      try {
        const lg = await logs({ address: PTR_1155, topics: [T1155, null, '0x' + W(BigInt(POOL_ADDR))] }, Math.max(1, head - 9999), head, 9999);
        for (const l of lg) if (l.topics && l.topics[3]) { const to = tad(l.topics[3]); if (!PV_SEEN.has(to)) cand.push(to); }
      } catch (e) {}
    }
    if (cand.length) await probeVaults(cand).catch(e => console.error('pool probe', e.message));
    const addrs = [POOL_ADDR, ...PV_MAP.keys()];
    const byKey = new Map();
    for (const addr of addrs) {
      const ix = AGG && AGG.own ? AGG.own(addr) : null;
      if (ix) for (const [ci, id] of ix.items) { const cp = ix.cs[ci]; if (MINERS.includes(cp)) byKey.set(cp + ':' + id, { cp, id, vault: addr }); }
      const lv = PV_LIVE.get(addr);
      if (lv) for (const x of lv.values()) byKey.set(x.cp + ':' + x.id, { cp: x.cp, id: x.id, vault: addr });
    }
    const list = [...byKey.values()], items = [];
    if (list.length) {
      const r = await mc(list.flatMap(x => [[x.cp, '0x6352211e' + W(x.id)], [MINING, '0x10eafa00' + W(x.cp) + W(x.id)]]));
      const own = [];
      list.forEach((x, k) => {
        const o = r[2 * k], key = r[2 * k + 1]; if (!o || !key) return;
        const curOwner = ad(o, 0);
        if (curOwner === POOL_ADDR || PV_MAP.has(curOwner)) own.push({ ...x, vault: curOwner, key });
      });
      if (own.length) {
        const [g, p0] = await Promise.all([mc(own.map(x => [MINING, '0x0527edc2' + x.key.slice(2)])), mc(own.map(x => [MINING, '0x1808eeb8' + x.key.slice(2)]))]);
        const bem = h => h ? Number(BigInt('0x' + h.slice(2, 66))) / 1e8 : null, nwd = (h, i) => h && h.length >= 2 + 64 * (i + 1) ? Number(BigInt('0x' + h.substr(2 + i * 64, 64))) : 0;
        own.forEach((x, k) => { if (!g[k]) return; items.push({ cp: x.cp, id: x.id, vault: x.vault, st: nwd(g[k], 9), vw: nwd(g[k], 19), uw: nwd(g[k], 20), pend: bem(p0[k]) }); });
      }
    }
    const vMap = new Map();
    vMap.set(POOL_ADDR, { address: POOL_ADDR, label: 'Collection Wallet', kind: 'pool', auto: false, rigs: 0, mining: 0, vw: 0, uw: 0, pend: 0 });
    for (const [a, v] of PV_MAP) vMap.set(a, { address: a, label: v.label, kind: 'vault', auto: !!v.auto, discoveredAt: v.discoveredAt || 0, cpu: v.cpu || null, nandToken: v.nandToken || null, latchToken: v.latchToken || null, rigs: 0, mining: 0, vw: 0, uw: 0, pend: 0 });
    for (const x of items) {
      const v = vMap.get(x.vault); if (!v) continue;
      v.rigs++; if (x.st === 1) { v.mining++; v.vw += x.vw; v.uw += x.uw; } if (x.pend != null) v.pend = +(v.pend + x.pend).toFixed(6);
    }
    const vaults = [...vMap.values()];
    const totals = { vaults: PV_MAP.size, rigs: items.length, mining: items.filter(x => x.st === 1).length, vw: items.filter(x => x.st === 1).reduce((s, x) => s + x.vw, 0), uw: items.filter(x => x.st === 1).reduce((s, x) => s + x.uw, 0), pend: +items.reduce((s, x) => s + (x.pend || 0), 0).toFixed(6) };
    const j = { ok: true, t: Date.now(), block: head, pool: POOL_ADDR, vaults, totals, items: items.sort((a, b) => (b.st === 1) - (a.st === 1) || a.id - b.id) };
    PL.c = { at: Date.now(), j }; return j;
  })().finally(() => { PL.p = null; });
  return PL.p;
}
// ---- /xl (X Layer hackathon, spec-xlayer-market): Rig Bridge vouchers on X Layer (ERC721Enumerable "TapeOut Rig", UUPS proxy) + the rig each one
// stands for on BNB (vault.rigs on the voucher -> circuits, circuitId, power) with mining state and pending BEM. 60 s cache, one read at a time.
const XRPCS = (E.XRPC_URLS || 'https://rpc.xlayer.tech,https://xlayerrpc.okx.com,https://xlayer.drpc.org').split(','),
  VOUCH = '0x9cfc959cd42b2e1d39a0d850c528210e818ae520', XL = { c: null, p: null }, XL_MAX = 200;
async function xmc(calls) { // Multicall3 has the same address on X Layer
  const out = []; for (let i = 0; i < calls.length; i += 100) {
    const data = I3.encodeFunctionData('aggregate3', [calls.slice(i, i + 100).map(([t, d]) => [t, true, d])]);
    out.push(...I3.decodeFunctionResult('aggregate3', await rpc('eth_call', [{ to: MC, data }, 'latest'], XRPCS))[0].map(x => x.success && x.returnData !== '0x' ? x.returnData : null)); }
  return out;
}
async function xl() {
  if (XL.c && Date.now() - XL.c.at < 60000) return XL.c.j; if (XL.p) return XL.p;
  XL.p = (async () => {
    const n = Math.min(XL_MAX, Number(BigInt(await rpc('eth_call', [{ to: VOUCH, data: '0x18160ddd' }, 'latest'], XRPCS))));
    const ids = (await xmc([...Array(n).keys()].map(i => [VOUCH, '0x4f6ccce7' + W(i)]))).filter(Boolean).map(h => BigInt(h));
    const r = await xmc(ids.flatMap(v => [[VOUCH, '0x6352211e' + W(v)], [VOUCH, '0x05244d77' + W(v)]]));
    const L = ids.map((v, k) => { const o = r[2 * k], g = r[2 * k + 1]; if (!o || !g) return null; const w = i => BigInt('0x' + g.substr(2 + i * 64, 64));
      return { v: Number(v), holder: ad(o, 0), cp: ad(g, 0), id: Number(w(2)), power: Number(w(3)), synced: Number(w(1)) }; }).filter(Boolean);
    const q = await xmc([[VOUCH, '0x12b0815f' + W(L.length ? L[0].v : 1)]]).catch(() => [null]); // quoteRedeem: OKB to send the redeem message
    const k = L.length ? await mc(L.map(x => [MINING, '0x10eafa00' + W(x.cp) + W(x.id)])) : [];
    const ok = L.map((x, i) => ({ ...x, key: k[i] })).filter(x => x.key), [g, p] = ok.length ? await Promise.all([mc(ok.map(x => [MINING, '0x0527edc2' + x.key.slice(2)])), mc(ok.map(x => [MINING, '0x1808eeb8' + x.key.slice(2)]))]) : [[], []];
    const nwd = (h, i) => h && h.length >= 2 + 64 * (i + 1) ? Number(BigInt('0x' + h.substr(2 + i * 64, 64))) : 0;
    const items = ok.map((x, i) => ({ v: x.v, holder: x.holder, cp: x.cp, id: x.id, power: x.power, synced: x.synced, st: nwd(g[i], 9), vw: nwd(g[i], 19), uw: nwd(g[i], 20), pend: p[i] ? Number(BigInt(p[i].slice(0, 66))) / 1e8 : null }));
    const j = { ok: true, t: Date.now(), chain: 196, voucher: VOUCH, proxy: 'ERC1967 UUPS', supply: n, redeemOkb: q[0] ? Number(BigInt(q[0].slice(0, 66))) / 1e18 : null, items };
    XL.c = { at: Date.now(), j }; return j;
  })().finally(() => { XL.p = null; });
  return XL.p;
}
// TapeCode-Test1 (X Layer, TapeOut founder's collection) trades on OKX NFT market, read from OKX's own web endpoints (no key), cached 60 s
const XC = { id: 20687112, ca: '0x0e91460d6823c711643e650a9a4c0cc21de41614', url: 'https://web3.okx.com/nft/collection/xlayer/tapecode-test1', c: null, p: null };
async function xc() {
  if (XC.c && Date.now() - XC.c.at < 60000) return XC.c.j; if (XC.p) return XC.p;
  const O = 'https://web3.okx.com/priapi/v1/nft/', h = { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' };
  const get = async (r) => { const j = await r.json(); if (j.code !== 0) throw Error('okx ' + j.code); return j.data; };
  XC.p = (async () => {
    const [m, s] = await Promise.all([
      fetch(O + 'secondary/market', { method: 'POST', headers: h, body: JSON.stringify({ projectIn: [XC.id], sortBy: 'makeOrderUsd', stateIn: [], ownerAddressIn: [], nameSearch: '', priceRangeCurrency: '', priceRangeMax: '', priceRangeMin: '', pageNum: 1, pageSize: 24 }), signal: AbortSignal.timeout(15000) }).then(get),
      fetch(O + 'stats/collection/prices?inclOutlier=false&timeType=2&noWash=1&projectId=' + XC.id, { headers: h, signal: AbortSignal.timeout(15000) }).then(get)]);
    const n = x => x == null || x === '' ? null : Number(x), v = o => o && n(o.value);
    const items = (m.list || []).filter(x => x.sale && x.sale.price).map(x => ({ id: Number(x.tokenId), price: n(x.sale.price), cur: x.sale.currency, owner: x.ownerAddress, exp: x.sale.expiration || null, last: x.lastPrice ? n(x.lastPrice.price) : null }));
    const bo = (m.list || []).find(x => x.bestOffer && x.bestOffer.price);
    const j = { ok: true, t: Date.now(), chain: 196, name: 'TapeCode-Test1', contract: XC.ca, market: XC.url, floor: items.length ? items[0].price : v(s.floorPrice), bestOffer: bo ? n(bo.bestOffer.price) : null, bestOfferCur: bo ? bo.bestOffer.currency : null,
      d7: { sales: v(s.salesCount), volume: v(s.volume), avg: v(s.avgPrice) }, items };
    XC.c = { at: Date.now(), j }; return j;
  })().finally(() => { XC.p = null; });
  return XC.p;
}
// one wallet's TapeCode-Test1 NFTs (OKX index, up to 50; the site checks ownerOf on chain before any trade), cached 60 s per wallet
const XO = new Map();
async function xcOwn(a) {
  const c = XO.get(a); if (c && Date.now() - c.at < 60000) return c.j;
  const r = await fetch('https://web3.okx.com/priapi/v1/nft/secondary/market', { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ projectIn: [XC.id], sortBy: 'makeOrderUsd', stateIn: [], ownerAddressIn: [a], nameSearch: '', priceRangeCurrency: '', priceRangeMax: '', priceRangeMin: '', pageNum: 1, pageSize: 50 }) }).then(x => x.json());
  if (r.code !== 0) throw Error('okx ' + r.code);
  const j = { ok: true, t: Date.now(), owner: a, items: (r.data.list || []).filter(x => String(x.ownerAddress).toLowerCase() === a).map(x => ({ id: Number(x.tokenId), okxAsk: x.sale && x.sale.price ? Number(x.sale.price) : null })) };
  if (XO.size > 500) XO.clear(); XO.set(a, { at: Date.now(), j }); return j;
}
// agent gate (spec-xlayer-market D), built on first use. BEM USD = last 5m point of the pre-computed chart (same number the site shows).
let AG = null, BU = { t: 0, p: null };
function bemUsd() { const x = AGG && AGG.chart(); if (!x) return BU.p; /* keep the last good price while the chart refreshes */ if (x.t !== BU.t) { try { const tf = JSON.parse(x.body).tf, s = tf && (tf['5m'] || Object.values(tf)[0]); BU = { t: x.t, p: s && s.p && s.p.length ? s.p[s.p.length - 1] : BU.p }; } catch (e) { BU = { t: x.t, p: BU.p }; } } return BU.p; }
let AGB = null; // BNB Chain agent gate (og-agent-bsc.js): buy + fair offers as unsigned steps
function agentBsc() { return AGB || (AGB = require('./og-agent-bsc.js')({ B, rpc, mc, listings: () => listings(), cpus: CPUS, feeTo: B.cfg(false).bidFeeTo, api: E.PUBLIC_API || 'https://api.owlgate.xyz',
  fair: (cp, v, w) => { const j = fairJ(); return j ? fairOf(j, cp, v, w) : null; }, enabled: () => { const w = watch(); return B.enabled(!!(w && w.paused)); } }), B.setPending(id => AGB.pending(id)), AGB); }
function agent() { return AG || (AG = { route: require('./og-agent.js')({ B, xl, xmc, mc, xrpc: (m, p) => rpc(m, p, XRPCS), bemUsd, feeTo: B.cfg(false).bidFeeTo, api: E.PUBLIC_API || 'https://api.owlgate.xyz', enabled: () => { const w = watch(); return B.enabled(!!(w && w.paused)); } }) }); }
function handler(req, res) {
  const u = new URL(req.url, 'http://x'), ip = ipOf(req);
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': ALLOW_ORIGIN, 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS', 'access-control-allow-headers': 'content-type, accept, mcp-protocol-version, mcp-session-id, authorization', 'access-control-expose-headers': 'mcp-session-id', 'access-control-max-age': '86400' }); return res.end(); }
  const p = u.pathname.replace(/\/+$/, '') || '/';
  if (/^\/(bids(\/refresh)?|free)$/.test(p)) { if (limited(ip)) return send(res, 429, { error: 'rate limit' }); const w = watch(); B.route(req, res, p, u, send, ip, !!(w && w.paused)).catch(e => { try { send(res, 500, { error: 'internal' }); } catch (x) {} console.error('bids route', e.message); }); return; }
  if (p === '/mcp/stats') return send(res, 200, mcpStats(u));
  if (p === '/seats') { if (limited(ip)) return send(res, 429, { error: 'rate limit' }); if (!SEATS) return send(res, 503, { error: 'seats off' }); // s85: rigs that lost a PoD best seat
    const h = Number(u.searchParams.get('hours')) || 24; return send(res, 200, { ok: true, ...SEATS.health(), hours: Math.min(168, Math.max(1, h)), rule: 'Demoted events of the TapeOut mining contract; power = verifWeight before and after', items: SEATS.list(h).map(s => ({ cp: s.cp, tid: s.tid, ...seatOut(s) })) }); }
  if (p === '/mcp') { if (limited(ip)) return send(res, 429, { error: 'rate limit' }); return mcp(req, res); }
  if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
  if (limited(ip)) return send(res, 429, { error: 'rate limit' });
  if (p === '/health') return send(res, S ? 200 : 503, health());
  if (p === '/config.json') return send(res, 200, { ...config(), listed: LISTED });
  if (p === '/rank' || p === '/tx7d' || p === '/chart' || p === '/ci7d') { const r = AGG && (p === '/rank' ? AGG.rank() : p === '/chart' ? AGG.chart() : p === '/ci7d' ? AGG.ci() : AGG.tx()); return r ? sendPre(res, r) : send(res, 503, { error: 'not ready' }); } // pre-computed site tabs, written by the tsd-agg process
  if (p === '/ev') return evCount(u, String(req.headers['user-agent'] || '')) ? send(res, 200, { ok: true }) : send(res, 400, { error: 'bad event' });
  if (p === '/funnel') return send(res, 200, funnel(u));
  if (p === '/mm') { if (limited(ip)) return send(res, 429, { error: 'rate limit' }); const c = mmAuth(req); if (c !== 200) return send(res, c, { error: c === 503 ? 'mm view off' : 'bad key' }); let d = null; try { d = mmData(); } catch (e) { console.error('mm', e.message); } return d ? send(res, 200, d) : send(res, 503, { error: 'no mm state' }); }
  if (p === '/ref/stats') { const s = refStats(u); return s ? send(res, 200, s) : send(res, 400, { error: 'bad wallet' }); }
  if (p === '/ref/code') { const c = refCode(u); return c ? send(res, 200, c) : send(res, 404, { error: 'unknown code' }); }
  if (p === '/ref') return refLog(u) ? send(res, 200, { ok: true }) : send(res, 400, { error: 'bad ref' });
  if (p.startsWith('/bsc/') && agentBsc()(p, u, res, send)) return;
  if (p.startsWith('/xl/') && agent().route(p, u, res, send)) return; // agent gate (og-agent.js): market read + unsigned tx steps
  if (p === '/xl') return xl().then(j => send(res, 200, j), e => { console.error('xl', e.message); send(res, 502, { error: 'chain read failed' }); });
  if (p === '/xc' && u.searchParams.get('owner')) { const a = String(u.searchParams.get('owner')).toLowerCase(); if (!/^0x[0-9a-f]{40}$/.test(a)) return send(res, 400, { error: 'bad wallet' }); return xcOwn(a).then(j => send(res, 200, j), e => { console.error('xc owner', e.message); send(res, 502, { error: 'okx read failed' }); }); }
  if (p === '/xc') return xc().then(j => send(res, 200, j), e => { console.error('xc', e.message); send(res, 502, { error: 'okx read failed' }); });
  if (p === '/pool') return poolData().then(j => send(res, 200, j), e => { console.error('pool', e.message); send(res, 502, { error: 'chain read failed' }); });
  if (p === '/rig') { const a = String(u.searchParams.get('a') || '').toLowerCase(); if (!/^0x[0-9a-f]{40}$/.test(a)) return send(res, 400, { error: 'bad wallet' }); return rig(a).then(r => send(res, r.code, r.body), e => { console.error('rig', e.message); send(res, 502, { error: 'chain read failed' }); }); }
  if (!S) return send(res, 503, { error: 'indexing, try again', ...health() });
  if (p === '/fair') { const r = fair(u); return r ? send(res, r.code, r.body) : send(res, 503, { error: 'sales not ready' }); }
  if (p === '/listings') { // ext: other-market asks, chain-verified, cost = price + buyer fee (D52). ?cp=&tid= = one circuit (site Check)
    const cp = String(u.searchParams.get('cp') || '').toLowerCase(), tid = String(u.searchParams.get('tid') || ''), one = /^0x[0-9a-f]{40}$/.test(cp) && /^\d{1,12}$/.test(tid), m = x => !one || (x.cp === cp && x.tid === tid);
    return send(res, 200, { ...health(), listed: LISTED, tu: S.tu, total: Object.keys(S.listings).length, items: listings(one || u.searchParams.get('all') === '1').filter(m).map(x => ({ ...x, src: 'cmkt', cost: x.px })), ext: EXT ? EXT.items().filter(m) : [] });
  }
  if (p === '/trades') { const h = Math.min(TRADE_DAYS * 24, Math.max(1, Number(u.searchParams.get('hours')) || 24)); return send(res, 200, { ...health(), hours: h, items: trades(h) }); }
  if (p === '/stats') return send(res, 200, { ...health(), ...stats() });
  if (p === '/stream') {
    const n = perIp.get(ip) || 0; if (subs.size >= MAX_SSE || n >= IP_SSE) return send(res, 429, { error: 'too many streams' });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': ALLOW_ORIGIN });
    res.write('retry: 3000\n\n'); res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
    subs.add(res); perIp.set(ip, n + 1);
    req.on('close', () => { subs.delete(res); const m = (perIp.get(ip) || 1) - 1; if (m > 0) perIp.set(ip, m); else perIp.delete(ip); });
    return;
  }
  send(res, 404, { error: 'not found' });
}

// Watchdog: a cycle that never settles (seen 2026-10-29: cycles stuck for 30+ min, no error) froze the head and the bid re-checks.
// If no loop turn finishes within HANG_MS (bootstrap excluded: the first full read takes minutes), log and exit; pm2 restarts the process (state.json + bids SQLite are on disk).
const HANG_MS = Number(E.HANG_MS || 180000); let lastTurn = Date.now();
async function loop() {
  setInterval(() => { if ((S && Date.now() - lastTurn > HANG_MS) || (bidsBusy && Date.now() - bidsAt > HANG_MS)) { console.error(new Date().toISOString(), `watchdog: poll turn ${Math.round((Date.now() - lastTurn) / 1000)} s ago, bids tick busy ${bidsBusy ? Math.round((Date.now() - bidsAt) / 1000) + ' s' : 'no'}, exiting for pm2 restart`); process.exit(1); } }, 15000).unref();
  for (;;) {
    const t0 = Date.now(); lastTurn = t0;
    try { const r = await cycle(); meta.cycles++; meta.lastOkAt = new Date().toISOString(); if (r.boot || r.trades || r.rm || r.up > 5) console.log(new Date().toISOString(), JSON.stringify(r)); }
    catch (e) { noteErr(String(e.message).slice(0, 200)); console.error(meta.lastErrAt, 'cycle failed (state kept):', meta.lastErr); }
    lastTurn = Date.now();
    await new Promise(r => setTimeout(r, Math.max(500, POLL_MS - (Date.now() - t0))));
  }
}
// Bids: expire + re-check open orders on both chains on their own timer, so X Layer orders stay fresh even when the BSC poll is idle or failing
const BIDS_MS = Number(E.BIDS_MS || 10000); let bidsBusy = false, bidsAt = 0;
function bidsLoop() {
  setInterval(async () => {
    if (bidsBusy || !B.ok()) return; bidsBusy = true; bidsAt = Date.now();
    try { await B.tick(); } catch (e) { noteErr('bids tick: ' + String(e.message).slice(0, 180)); }
    finally { bidsBusy = false; }
  }, BIDS_MS).unref();
}
let EXT = null, AGG = null; // AGG: Rank / Market pre-compute (tsd-agg.js); AGG_ENABLED=0 turns it off
function initAgg() { if (LITE || E.AGG_ENABLED === '0') return null; return AGG = G.reader(DIR, E); } // the tsd-agg process writes, the API only reads
 // other-market asks (tsd-ext.js); EXT_ENABLED=0 turns it off
function initExt() { if (LITE || E.EXT_ENABLED === '0') return null; EXT = X.init({ post, rpcs: RPCS, cpus: MINERS, mining: readMine, env: E }); EXT.start(); return EXT; }
function initBids() { return B.init({ dir: DIR, rpc, mc, logs, cpus: MINERS, env: E, xl: { rpc: (m, p) => rpc(m, p, XRPCS), mc: xmc }, feeTo: E.BID_FEE_TO, head: () => ({ block: S ? S.cursor : 0, ts: S ? S.ts : 0 }), emit: () => emit('bids', B.top()) }); }
function start() {
  S = rd('state.json'); if (S && S.v !== 1) S = null; initBids();
  const srv = http.createServer(handler); srv.listen(PORT, HOST, () => console.log(`tsd-api ${VERSION} on ${HOST}:${PORT}, state ${DIR}, rpc ${RPCS[0]}`));
  setInterval(() => { for (const c of subs) try { c.write(': ping\n\n'); } catch (e) {} }, 15000).unref();
  loop(); bidsLoop(); initExt(); initAgg();
  if (!LITE && E.SEATS_ENABLED !== '0') { SEATS = SE.init({ dir: DIR, env: E }); SEATS.start(); }
  return srv;
}
async function main() {
  if (has('--once')) { S = rd('state.json'); if (S && S.v !== 1) S = null; let r; do { r = await cycle(); console.log(JSON.stringify(r)); } while (!r.idle && !r.boot && r.block < r.head - CONF); console.log(JSON.stringify(stats())); return; }
  start();
}
module.exports = { _hint: hint, _fairOf: fairOf, _enrich: enrichTrades, _poolData: poolData, _probeVaults: probeVaults, _pvMap: PV_MAP, LISTED, CPUS, _fullPass: fullPass, _fr: FR, readListings, readNext, soldRec, health, stats, handler, cycle, config, initBids, readMine, _setExt: x => { EXT = x; }, _setAgg: x => { AGG = x; }, _setSeats: x => { SEATS = x; }, _rpc: rpc, _mc: mc, _logs: logs, DIR, B, _state: () => S, _set: s => { S = s; }, CMKT, CPUS };
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
