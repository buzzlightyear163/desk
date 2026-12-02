// GET /api/pulse — the two lanes that count in an eval, live from Jupiter's free pump.fun feed:
//   Final Stretch = still on the bonding curve at 80%+     Migrated = curve completed in the last 24h
// Cached for a few seconds and shared by every visitor. No API key.
const L = require("./_lib");
const GEMS = "https://datapi.jup.ag/v1/pools/gems";
const num = v => (v === null || v === undefined || v === "" || isNaN(+v)) ? null : +v;
let CACHE = null, AT = 0, BUSY = null, GFS = null, GAT = 0;

function norm(pool){
  const b = pool.baseAsset || {}, a = b.audit || {}, s5 = b.stats5m || {}, s1 = b.stats1h || {};
  const c = {
    m: b.id, sym: String(b.symbol || "?").replace(/^\$+/, "").slice(0, 16), name: String(b.name || "").slice(0, 48), img: b.icon || null,
    p: num(pool.bondingCurve) ?? num(b.bondingCurve), mcap: num(b.mcap) ?? num(b.fdv), liq: num(pool.liquidity), holders: num(b.holderCount),
    v5: (num(s5.buyVolume) || 0) + (num(s5.sellVolume) || 0), b5: num(s5.numBuys), s5: num(s5.numSells), ch1: num(s1.priceChange), ch5: num(s5.priceChange),
    top10: num(a.topHoldersPercentage), dev: num(a.devBalancePercentage),
    created: Date.parse(b.createdAt || pool.createdAt) || null, grad: Date.parse(b.graduatedAt) || null,
    tw: b.twitter || null, web: b.website || null
  };
  L.remember(c.m, c);
  return c;
}
// Second source for the Final Stretch: the most traded pump.fun curves on GeckoTerminal, with their real curve %.
// Jupiter's list is sorted by curve %, so dead shells parked at 99% can push every real coin out of it.
const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
async function geckoStretch(){
  if (GFS && L.now() - GAT < 20000) return GFS;
  const pages = await Promise.all([1, 2, 3].map(n => L.getJSON(`${GT}/dexes/pump-fun/pools?sort=h24_volume_usd_desc&page=${n}`, {}, 8000).catch(() => ({ data: [] }))));
  const pools = pages.flatMap(p => p.data || []).filter(p => {
    const a = p.attributes || {}, q = (((p.relationships || {}).quote_token || {}).data || {}).id || "";
    return q.endsWith("So11111111111111111111111111111111111111112") && +a.reserve_in_usd > 500;
  });
  const byMint = new Map();
  pools.forEach(p => { const m = ((((p.relationships || {}).base_token || {}).data || {}).id || "").replace(/^solana_/, ""); if (L.isAddr(m) && !byMint.has(m)) byMint.set(m, p.attributes); });
  const mints = [...byMint.keys()].slice(0, 60), out = [];
  for (let i = 0; i < mints.length; i += 30){
    const j = await L.getJSON(`${GT}/tokens/multi/${mints.slice(i, i + 30).join(",")}`, {}, 8000).catch(() => ({ data: [] }));
    (j.data || []).forEach(t => {
      const a = t.attributes || {}, lp = a.launchpad_details || {}, pa = byMint.get(a.address) || {};
      if (lp.completed || !(lp.graduation_percentage >= L.RULES.minCurve)) return;
      const tx5 = (pa.transactions || {}).m5 || {}, tx1 = (pa.transactions || {}).h1 || {};
      if ((tx1.buys || 0) + (tx1.sells || 0) < 10) return;            // nobody trading it = not a real stretch
      const c = { m: a.address, sym: String(a.symbol || "?").replace(/^\$+/, "").slice(0, 16), name: String(a.name || "").slice(0, 48),
        img: a.image_url && !/missing/.test(a.image_url) ? a.image_url : null, p: Math.min(99.9, +lp.graduation_percentage),
        mcap: +pa.fdv_usd || +a.fdv_usd || null, liq: +pa.reserve_in_usd || null, holders: null,
        v5: +((pa.volume_usd || {}).m5) || 0, b5: tx5.buys ?? null, s5: tx5.sells ?? null, ch1: num((pa.price_change_percentage || {}).h1),
        created: Date.parse(pa.pool_created_at) || null, grad: null, tw: null, web: null, src: "gt" };
      L.remember(c.m, c); out.push(c);
    });
  }
  GFS = out.sort((x, y) => y.p - x.p); GAT = L.now();
  return GFS;
}
async function refresh(){
  const body = { aboutToGraduate: { timeframe: "24h", launchpads: ["pump.fun"], minBondingCurve: L.RULES.minCurve, maxBondingCurve: 99.5 },
                 graduated: { timeframe: "24h", launchpads: ["pump.fun"] } };
  const [j, usd] = await Promise.all([
    L.getJSON(GEMS, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) }, 9000),
    L.solUsd()
  ]);
  // Drop dust: shells with a couple of holders, no flow or a pool nobody can trade against.
  const live = c => (c.v5 || 0) > 0 || (c.b5 || 0) + (c.s5 || 0) > 0 || (c.created && L.now() - c.created < 30 * 60e3);
  const fs = ((j.aboutToGraduate || {}).pools || []).map(norm)
    .filter(c => c.m && c.p >= L.RULES.minCurve && c.p < 100 && (c.holders || 0) >= 25 && (c.mcap || 0) >= 5000 && live(c))
    .sort((a, b) => b.p - a.p).slice(0, 40);
  const mig = ((j.graduated || {}).pools || []).map(norm)
    .filter(c => c.m && (c.liq || 0) >= 3000 && (c.holders || 0) >= 30 && (c.mcap || 0) >= 5000)
    .sort((a, b) => (b.grad || 0) - (a.grad || 0)).slice(0, 40);
  let all = fs, source = "jupiter";
  if (fs.length < 6){
    const g = await geckoStretch().catch(() => []);
    const seen = new Set(fs.map(c => c.m));
    all = fs.concat(g.filter(c => !seen.has(c.m))).sort((x, y) => y.p - x.p).slice(0, 40);
    if (g.length) source = "jupiter+geckoterminal";
  }
  CACHE = { t: L.now(), source, solUsd: usd, fs: all, mig }; AT = L.now();
  return CACHE;
}
async function probe(){
  const base = { timeframe: "24h", launchpads: ["pump.fun"], minBondingCurve: 80, maxBondingCurve: 99.5 };
  const vars = { plain: {}, minHolderCount: { minHolderCount: 25 }, minHolders: { minHolders: 25 }, minMcap: { minMcap: 8000 }, minVolume24h: { minVolume24h: 5000 }, minLiquidity: { minLiquidity: 3000 }, minTxns24h: { minTxns24h: 100 }, minOrganicScore: { minOrganicScore: 10 } };
  const out = {};
  for (const [k, v] of Object.entries(vars)){
    try {
      const r = await fetch(GEMS, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ aboutToGraduate: Object.assign({}, base, v) }) });
      const j = await r.json().catch(() => ({}));
      const pools = ((j.aboutToGraduate || {}).pools || []);
      out[k] = { st: r.status, n: pools.length, top: pools.slice(0, 4).map(x => [x.baseAsset && x.baseAsset.symbol, Math.round(+x.bondingCurve), x.baseAsset && x.baseAsset.holderCount]) };
    } catch (e){ out[k] = { err: String(e.message) }; }
  }
  try {
    const r = await fetch(`${GT}/dexes/pump-fun/pools?sort=h24_volume_usd_desc&page=1`); out.gtPools = r.status;
    const r2 = await fetch(`${GT}/tokens/multi/EvnbdZT65P2zU1dWLrWSxiZ615y8bnkSp7YWrnVQpump`); const j2 = await r2.json().catch(() => ({}));
    out.gtMulti = [r2.status, ((j2.data || [])[0] || {}).attributes ? j2.data[0].attributes.launchpad_details : null];
  } catch (e){ out.gtErr = String(e.message); }
  return out;
}
module.exports = L.handle(async (req, res) => {
  if (req.query && req.query.probe === "1"){ res.setHeader("cache-control", "no-store"); return await probe(); }
  if (!CACHE || L.now() - AT > 4000){
    BUSY = BUSY || refresh().finally(() => { BUSY = null; });
    try { await BUSY; } catch (e){ if (!CACHE) throw new L.HttpError(502, "The coin feed is reconnecting."); }
  }
  res.setHeader("cache-control", "public, s-maxage=4, stale-while-revalidate=20");
  res.setHeader("access-control-allow-origin", "*");
  return CACHE;
});
