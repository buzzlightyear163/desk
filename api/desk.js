// GET /api/desk — the public desk: leaderboard, verdicts, the funded wall, the desk wallet, exposure, the copy
// log, payouts, buybacks and creator fees claimed. Every call marks live evals and funded books to market and
// only writes when a verdict lands or an equity point is due. ?cron=1 is the daily safety run (vercel.json).
const L = require("./_lib");

module.exports = L.handle(async (req, res) => {
  const [bal, solUsd] = await Promise.all([L.deskBalance(), L.solUsd()]);
  const base = { at: L.now(), rules: L.publicRules(), ca: L.CA() || null, storage: L.hasStore(), solUsd, nextSettle: L.nextSettle(), desk: { wallet: bal.wallet, sol: bal.sol } };
  if (!L.hasStore()){
    res.setHeader("cache-control", "public, s-maxage=20, stale-while-revalidate=60");
    return Object.assign(base, { stats: { started: 0, passed: 0, blown: 0, copied: 0, live: 0, funded: 0 }, board: [], verdicts: [], wall: [], log: [], pay: [], bb: [], fees: [],
      ctl: { brake: false, maxExposure: 2, alloc: L.RULES.alloc }, exposure: 0, worker: null });
  }
  const cron = !!req.query.cron, P = L.pathFor(req);
  const cached = await L.load(cron, P);
  const liveEv = Object.values(cached.doc.ev).filter(e => e.st === "live");
  const liveFd = Object.values(cached.doc.fd).filter(f => f.st === "live");
  const mints = [...new Set([...liveEv, ...liveFd].flatMap(b => Object.keys(b.pos)))];
  const { px } = await L.quotes(mints);
  let doc = structuredClone(cached.doc), dirty = false;
  Object.values(doc.ev).forEach(e => { if (L.markEval(doc, e, px)) dirty = true; });
  Object.values(doc.fd).forEach(f => { if (L.markFunded(doc, f, px)) dirty = true; });
  if (dirty){
    try { doc = await L.mutate(d => { Object.values(d.ev).forEach(e => L.markEval(d, e, px)); Object.values(d.fd).forEach(f => L.markFunded(d, f, px)); return d; }, P); }
    catch (e){ /* someone else is writing: show the dry run */ }
  }
  const all = Object.values(doc.ev);
  const board = all.filter(e => e.st === "live").map(L.evalSummary).sort((a, b) => b.pnl - a.pnl).slice(0, 100);
  const verdicts = all.filter(e => e.st !== "live").map(L.evalSummary).sort((a, b) => b.done - a.done).slice(0, 40);
  const wall = Object.values(doc.fd).map(L.fundedPublic).sort((a, b) => (a.st === "live" ? 0 : 1) - (b.st === "live" ? 0 : 1) || b.real.realized - a.real.realized);
  const pub = o => ({ id: o.id, at: o.at, w: o.w, m: o.m, sym: o.sym, side: o.side, st: o.st, sol: o.sol ?? null, frac: o.frac ?? null, solIn: o.solIn ?? null, solOut: o.solOut ?? null, sig: o.sig || null, err: o.err || null, done: o.done || null });
  const hb = doc.hb && L.now() - doc.hb.at < 3 * 60 * 1000 ? doc.hb : null;
  res.setHeader("cache-control", "public, s-maxage=10, stale-while-revalidate=30");
  return Object.assign(base, {
    stats: Object.assign({ live: board.length, funded: wall.filter(f => f.st === "live").length }, doc.stats),
    board, verdicts, wall,
    log: doc.q.slice(-60).reverse().map(pub),
    pay: doc.pay.slice(-40).reverse(), bb: doc.bb.slice(-20).reverse(), fees: doc.fees.slice(-20).reverse(),
    ctl: { brake: !!doc.ctl.brake, maxExposure: doc.ctl.maxExposure, alloc: doc.ctl.alloc },
    exposure: L.exposure(doc),
    worker: hb ? { at: hb.at, wallet: hb.wallet || null, sol: hb.sol ?? null } : (doc.hb ? { at: doc.hb.at, offline: true } : null)
  });
});
