// GET /api/gt?u=URL — read-only relay for GeckoTerminal, DexScreener and Jupiter when a browser can't
// reach them directly (CORS or rate limits). Only these hosts, only GET.
const ALLOW = ["api.geckoterminal.com", "api.dexscreener.com", "datapi.jup.ag", "lite-api.jup.ag"];
module.exports = async (req, res) => {
  let target;
  try { target = new URL(String((req.query && req.query.u) || "")); }
  catch (e){ res.status(400).json({ error: "bad url" }); return; }
  if (target.protocol !== "https:" || !ALLOW.includes(target.hostname)){ res.status(400).json({ error: "host not allowed" }); return; }
  try {
    const r = await fetch(target.toString(), { headers: { accept: "application/json" } });
    const body = await r.text();
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "public, s-maxage=10, stale-while-revalidate=30");
    res.status(r.status).send(body);
  } catch (e){ res.status(502).json({ error: "upstream failed" }); }
};
