// s85: PoD best-seat watcher. Reads Demoted(key, circuits, circuitId, taskId) from the TapeOut mining contract (BNB Chain):
// a rig that loses the best seat of a task loses its bonus, so its mining power (verifWeight) drops at once (task 61, #2475: 18510 -> 4110).
// Keeps 7 days of events in seats.json. Used by /seats, /fair (stale power) and the bot's "lost seat" alert. SEATS_ENABLED=0 turns it off.
const fs = require('fs'), path = require('path'), { Interface } = require('ethers');
const M = '0x7e2e0dc66a3bd9103e69b766afa62d9f7b697b46', KEEP = 7 * 864e5, STEP = 50000, POLL = 60e3;
const I = new Interface([
  'event Demoted(bytes32 indexed key, address indexed circuits, uint256 circuitId, uint32 taskId)',
  'function getMiner(bytes32 key) view returns (tuple(address circuits,uint64 circuitId,uint32 taskId,uint32 gateCount,uint32 stateCount,uint32 depth,uint64 area,uint32 mult,uint64 since,uint8 status,address registrant,uint32 nandBurn,uint32 latchBurn,uint64 bstar,uint64 bonus,bool optimal,uint64 commitBlock,uint64 firstUnusedId,uint64 stopBlock,uint128 verifWeight,uint128 unverWeight,uint256 debt))',
  'function getTask(uint32 taskId) view returns (tuple(uint8 kind,uint32 cycles,uint32 nIn,uint32 nOut,uint32 vectorCount,bool active,bytes32 vectorsRoot,string name,uint64 refArea,uint256 refCost,address refCircuits,uint64 refCircuitId))']);
const T_DM = I.getEvent('Demoted').topicHash;

function init({ dir, rpcs, env = {} }) {
  const F = path.join(dir, 'seats.json'), RP = rpcs && rpcs.length ? rpcs : ['https://bsc-rpc.publicnode.com', 'https://tapeout.net/rpc'];
  let st = { v: 1, cursor: 0, ev: [] }, names = {}, busy = false, timer = null, err = null;
  try { const x = JSON.parse(fs.readFileSync(F, 'utf8')); if (x.v === 1) st = x; } catch (e) {}
  const save = () => { const t = F + '.tmp'; fs.writeFileSync(t, JSON.stringify(st)); fs.renameSync(t, F); };
  async function rpc(m, p) { let e; for (let k = 0; k < RP.length * 2; k++) { try { const j = await fetch(RP[k % RP.length], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }), signal: AbortSignal.timeout(20000) }).then(r => r.json()); if (j.error) throw Error(j.error.message); return j.result; } catch (x) { e = x; await new Promise(r => setTimeout(r, 400 * (k + 1))); } } throw e; }
  const call = async (fn, args, tag = 'latest') => I.decodeFunctionResult(fn, await rpc('eth_call', [{ to: M, data: I.encodeFunctionData(fn, args) }, tag]))[0];
  const hx = n => '0x' + n.toString(16);
  async function taskName(id) { if (names[id] != null) return names[id]; try { names[id] = (await call('getTask', [id])).name || ''; } catch (e) { return ''; } return names[id]; }
  async function tick() {
    if (busy) return; busy = true;
    try {
      const head = parseInt(await rpc('eth_blockNumber', []), 16);
      if (!st.cursor) { const b0 = await rpc('eth_getBlockByNumber', [hx(head - 100000), false]), b1 = await rpc('eth_getBlockByNumber', [hx(head), false]);
        st.bps = 100000 / (parseInt(b1.timestamp, 16) - parseInt(b0.timestamp, 16)); st.cursor = head - Math.round(KEEP / 1000 * st.bps); }
      for (let a = st.cursor + 1; a <= head; a += STEP) {
        const z = Math.min(head, a + STEP - 1), logs = await rpc('eth_getLogs', [{ address: M, topics: [T_DM], fromBlock: hx(a), toBlock: hx(z) }]);
        for (const l of logs) {
          const e = I.parseLog(l).args, b = parseInt(l.blockNumber, 16), id = l.transactionHash + ':' + parseInt(l.logIndex, 16); if (st.ev.some(x => x.id === id)) continue;
          const [was, now, blk] = await Promise.all([call('getMiner', [e.key], hx(b - 1)).catch(() => null), call('getMiner', [e.key]), rpc('eth_getBlockByNumber', [hx(b), false])]);
          const vwB = was ? Number(was.verifWeight) : null, vwN = Number(now.verifWeight);
          st.ev.push({ id, b, t: parseInt(blk.timestamp, 16) * 1000, tx: l.transactionHash, task: Number(e.taskId), name: await taskName(Number(e.taskId)),
            cp: e.circuits.toLowerCase(), tid: e.circuitId.toString(), vwBefore: vwB, vwNow: vwN, uwNow: Number(now.unverWeight), dropPct: vwB ? Math.round((1 - vwN / vwB) * 100) : null });
        }
        st.cursor = z;
      }
      const cut = Date.now() - KEEP; st.ev = st.ev.filter(x => x.t >= cut).sort((x, y) => y.t - x.t); st.at = Date.now(); err = null; save();
    } catch (e) { err = String(e.message).slice(0, 160); } finally { busy = false; }
  }
  return {
    start() { if (env.SEATS_ENABLED === '0') return; tick(); timer = setInterval(tick, POLL); timer.unref && timer.unref(); },
    tick, // tests
    list(hours = 24) { const cut = Date.now() - Math.min(168, Math.max(1, hours)) * 36e5; return st.ev.filter(x => x.t >= cut); },
    of(cp, tid) { cp = String(cp).toLowerCase(); tid = String(tid); return st.ev.find(x => x.cp === cp && x.tid === tid) || null; }, // newest loss in 7 d
    health: () => ({ at: st.at || null, cursor: st.cursor, events: st.ev.length, err }),
  };
}
module.exports = { init, I, M };
