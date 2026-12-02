// GET /api/me?w=WALLET — one trader: live eval (marked to market), past evals, cooldown and the funded book
// with its copy orders (what the desk did with real SOL).
const L = require("./_lib");

module.exports = L.handle(async (req, res) => {
  const w = String(req.query.w || "").trim();
  if (!L.isAddr(w)) throw new L.HttpError(400, "That is not a Solana wallet address.");
  const base = { w, rules: L.publicRules(), storage: L.hasStore() };
  if (!L.hasStore()) return Object.assign(base, { current: null, last: null, history: [], funded: null, orders: [] });
  const P = L.pathFor(req);
  const cached = await L.load(!!req.query.fresh, P);
  let doc = cached.doc;
  const W = doc.w[w] || { ev: [] };
  const liveId = W.ev.find(id => doc.ev[id] && doc.ev[id].st === "live");
  const fd = doc.fd[w];
  const mints = [...(liveId ? Object.keys(doc.ev[liveId].pos) : []), ...(fd && fd.st === "live" ? Object.keys(fd.pos) : [])];
  const { px } = await L.quotes(mints);
  const copy = structuredClone(doc); let dirty = false;
  if (liveId && L.markEval(copy, copy.ev[liveId], px)) dirty = true;
  if (fd && copy.fd[w].st === "live" && L.markFunded(copy, copy.fd[w], px)) dirty = true;
  doc = copy;
  if (dirty){
    try { doc = await L.mutate(d => { if (liveId) L.markEval(d, d.ev[liveId], px); if (d.fd[w]) L.markFunded(d, d.fd[w], px); return d; }, P); } catch (e){}
  }
  const runs = (doc.w[w] || { ev: [] }).ev.map(id => doc.ev[id]).filter(Boolean);
  const cur = runs.find(e => e.st === "live") || null;
  const done = runs.filter(e => e.st !== "live").sort((a, b) => b.done - a.done);
  const last = done[0] && L.now() - done[0].done < 12 * L.HOUR ? L.evalDetail(done[0], px) : null;
  const f = doc.fd[w];
  res.setHeader("cache-control", "private, no-store");
  return Object.assign(base, {
    current: cur ? L.evalDetail(cur, px) : null, last,
    history: done.map(L.evalSummary),
    cool: (doc.w[w] || {}).cool > L.now() ? doc.w[w].cool : null,
    funded: f ? Object.assign(L.fundedPublic(f), L.bookView(f, px), { realPos: f.real.pos }) : null,
    orders: doc.q.filter(o => o.w === w).slice(-40).reverse(),
    nextSettle: L.nextSettle()
  });
});
