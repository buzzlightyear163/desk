// GET /api/pulse — the two lanes that count in an eval, live from Jupiter's free pump.fun feed:
//   Final Stretch = still on the bonding curve at 80%+     Migrated = curve completed in the last 24h
// Cached for a few seconds and shared by every visitor. No API key.
const L = require("./_lib");
const GEMS = "https://datapi.jup.ag/v1/pools/gems";
const num = v => (v === null || v === undefined || v === "" || isNaN(+v)) ? null : +v;
let CACHE = null, AT = 0, BUSY = null;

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
// Kept off the board: hateful names (this is a public brand page) and pools whose market cap is out of all
// proportion to their liquidity, which is how odd-supply tokens look on a 1B-supply launchpad.
const BAD = /(nigg|hitler|nazi|\bheil\b|\bkkk\b|\bjews?\b|faggot|\bfag\b|retard|\brape|1488)/i;
const listable = c => !BAD.test(c.sym + " " + c.name) && !(c.liq && c.mcap && c.mcap / c.liq > 150);
async function refresh(){
  // The filters keep dust out at the source: shells parked at 99% with two holders would otherwise fill the list.
  const body = { aboutToGraduate: { timeframe: "24h", launchpads: ["pump.fun"], minBondingCurve: L.RULES.minCurve, maxBondingCurve: 99.5, minHolderCount: 25, minMcap: 5000 },
                 graduated: { timeframe: "24h", launchpads: ["pump.fun"], minHolderCount: 30, minLiquidity: 3000 } };
  const [j, usd] = await Promise.all([
    L.getJSON(GEMS, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) }, 9000),
    L.solUsd()
  ]);
  // Same floor on our side, in case a filter is ever ignored.
  let fs = ((j.aboutToGraduate || {}).pools || []).map(norm)
    .filter(c => c.m && c.p >= L.RULES.minCurve && c.p < 100 && (c.holders || 0) >= 25 && (c.mcap || 0) >= 5000 && listable(c))
    .sort((a, b) => b.p - a.p).slice(0, 40);
  // Curves priced in something other than SOL can't be traded here, so they don't belong in the lane either.
  try { const { raw } = await L.quotes(fs.map(c => c.m)); fs = fs.filter(c => !(raw[c.m] && raw[c.m].notSol)); } catch (e){}
  const mig = ((j.graduated || {}).pools || []).map(norm)
    .filter(c => c.m && (c.liq || 0) >= 3000 && (c.holders || 0) >= 30 && (c.mcap || 0) >= 5000 && listable(c))
    .sort((a, b) => (b.grad || 0) - (a.grad || 0)).slice(0, 40);
  CACHE = { t: L.now(), source: "jupiter", solUsd: usd, fs, mig }; AT = L.now();
  return CACHE;
}
module.exports = L.handle(async (req, res) => {
  if (!CACHE || L.now() - AT > 4000){
    BUSY = BUSY || refresh().finally(() => { BUSY = null; });
    try { await BUSY; } catch (e){ if (!CACHE) throw new L.HttpError(502, "The coin feed is reconnecting."); }
  }
  res.setHeader("cache-control", "public, s-maxage=4, stale-while-revalidate=20");
  res.setHeader("access-control-allow-origin", "*");
  return CACHE;
});
