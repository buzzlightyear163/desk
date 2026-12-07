// POST /api/trade {token, book:"eval"|"funded", side:"buy"|"sell", mint, sol?, frac?, meta?}
// One paper fill against the live curve or pool, 1% fee and price impact included. The rules run before and
// after every fill. On a funded book the fill is also queued for the worker, which copies it with real SOL.
const L = require("./_lib");

module.exports = L.handle(async (req, res, body) => {
  if (req.method !== "POST") throw new L.HttpError(405, "POST only");
  res.setHeader("cache-control", "no-store");
  const w = L.readToken(body.token);
  const book = body.book === "funded" ? "funded" : "eval";
  const side = body.side === "sell" ? "sell" : "buy", mint = String(body.mint || "").trim();
  if (!L.isAddr(mint)) throw new L.HttpError(400, "Paste a valid token address.");
  if (L.CA() && mint === L.CA()) throw new L.HttpError(400, "$DESK itself can't be traded on the desk.");
  const meta = body.meta || {};
  L.remember(mint, { sym: meta.sym, name: meta.name, img: meta.img });
  const P = L.pathFor(req);
  const cached = await L.load(false, P);
  const doc0 = cached.doc;
  const held = book === "funded" ? Object.keys((doc0.fd[w] || { pos: {} }).pos)
    : Object.keys(((doc0.w[w] || { ev: [] }).ev.map(id => doc0.ev[id]).find(e => e && e.st === "live") || { pos: {} }).pos);
  const { px, raw } = await L.quotes([mint, ...held]);
  if (side === "buy" && !px[mint]){
    const r = raw[mint] || {};
    if (r.rpcError) throw new L.HttpError(503, "Quotes are reconnecting. Try again in a moment.");
    if (r.notPump) throw new L.HttpError(400, "Only pump.fun coins can be traded on the desk.");
    if (r.notSol) throw new L.HttpError(400, "This coin's curve isn't priced in SOL, so the desk can't trade it.");
    if (r.migrating) throw new L.HttpError(400, "This coin is migrating. Its pool isn't live yet.");
  }
  const m = Object.assign({}, L.META.get(mint) || {});

  const out = await L.mutate(doc => {
    let b, order = null;
    if (book === "funded"){
      b = doc.fd[w];
      if (!b || b.st !== "live") throw new L.HttpError(404, "You don't have a live funded book.");
      L.markFunded(doc, b, px);
      if (b.st !== "live") return { b, closed: true };
    } else {
      const id = ((doc.w[w] || { ev: [] }).ev).find(i => doc.ev[i] && doc.ev[i].st === "live");
      if (!id) throw new L.HttpError(404, "You have no live eval. Start one first.");
      b = doc.ev[id];
      L.markEval(doc, b, px);
      if (b.st !== "live") return { b, closed: true };
    }
    const rec = L.fill(b, side, mint, side === "buy" ? body.sol : body.frac, px, m);
    if (book === "funded"){
      order = L.enqueue(doc, b, side === "buy" ? { side, m: mint, sol: rec.sol } : { side, m: mint, frac: rec.frac });
      rec.order = order.id;
    }
    if (book === "funded") L.markFunded(doc, b, px, true); else L.markEval(doc, b, px, true);
    return { b, order, rec };
  }, P);

  const view = book === "funded" ? Object.assign(L.fundedPublic(out.b), L.bookView(out.b, px)) : L.evalDetail(out.b, px);
  return { book, current: view, closed: !!out.closed || out.b.st !== "live", fill: out.rec || null, order: out.order || null };
});
