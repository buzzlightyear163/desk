// GET /api/quote?m=MINT — the live quote the desk fills against: curve or pool reserves, lane and curve %.
// GET /api/quote?w=WALLET — a wallet's SOL balance (for the tracker).
const L = require("./_lib");

module.exports = L.handle(async (req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  const w = String(req.query.w || "").trim(), m = String(req.query.m || "").trim();
  if (w){
    if (!L.isAddr(w)) throw new L.HttpError(400, "That is not a Solana wallet address.");
    const r = await L.rpc("getBalance", [w, { commitment: "confirmed" }]).catch(() => null);
    res.setHeader("cache-control", "public, s-maxage=10");
    return { w, sol: r ? L.r4(r.value / 1e9) : null };
  }
  const list = m.split(",").map(s => s.trim()).filter(L.isAddr).slice(0, 20);
  if (!list.length) throw new L.HttpError(400, "Paste a valid token address.");
  const [{ px, raw }, solUsd] = await Promise.all([L.quotes(list), L.solUsd()]);
  const out = {};
  list.forEach(k => {
    const q = px[k], r = raw[k] || {};
    out[k] = q ? { m: k, kind: q.kind, lane: q.lane, prog: q.prog, vSol: q.vSol, vTok: q.vTok, spot: q.spot, mcapUsd: Math.round(q.spot * 1e9 * solUsd), sym: q.sym || null, name: q.name || null, img: q.img || null, dex: q.dex || null, pair: q.pair || null }
               : { m: k, missing: true, notPump: !!r.notPump, migrating: !!r.migrating, rpcError: !!r.rpcError };
  });
  if (req.query.debug === "1"){ let pda = null; try { pda = L.curvePda(list[0]); } catch (e){ pda = "err: " + e.message; } return { err: L.LAST_ERR, pda, rpcHost: (L.env("RPC_URL") || L.env("HELIUS_API_KEY")) ? "custom" : "publicnode", q: out }; }
  res.setHeader("cache-control", "public, s-maxage=3, stale-while-revalidate=6");
  return { t: L.now(), solUsd, fee: L.RULES.fee, minCurve: L.RULES.minCurve, q: out };
});
