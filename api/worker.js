// /api/worker — only the desk worker talks to this (header x-worker-key = WORKER_KEY).
//   GET  ?op=pull&wallet=&sol=   heartbeat + the next copy orders (marked "taken" for 2 minutes) + settlement data
//   POST {op:"result", id, ok, sig, solIn|solOut, qty, err}   what the worker did with real SOL
//   POST {op:"payout", w, profit, amount, sig}                 a weekly 80% payout that went out
//   POST {op:"buyback", sol, tokens, sig}                      the desk's share buying back $DESK
//   POST {op:"fees", sol, sig}                                 creator fees claimed into the desk wallet
const L = require("./_lib");

module.exports = L.handle(async (req, res, body) => {
  res.setHeader("cache-control", "no-store");
  const key = L.env("WORKER_KEY");
  if (!key || !L.safeEq(req.headers["x-worker-key"], key)) throw new L.HttpError(401, "Worker key missing or wrong.");
  const P = L.pathFor(req);

  if (req.method === "GET"){
    const out = await L.mutate(doc => {
      const t = L.now();
      const prev = doc.hb || {};
      doc.hb = { at: t, wallet: L.isAddr(req.query.wallet) ? req.query.wallet : (prev.wallet || null), sol: req.query.sol !== undefined && isFinite(+req.query.sol) ? +req.query.sol : (prev.sol ?? null) };
      const ready = doc.q.filter(o => o.st === "new" || (o.st === "taken" && t - (o.by || 0) > 120000));
      // one order per trader per pull keeps each trader's buys and sells in order
      const seen = new Set(doc.q.filter(o => o.st === "taken" && t - (o.by || 0) <= 120000).map(o => o.w)), pick = [];
      for (const o of ready){ if (seen.has(o.w)) continue; seen.add(o.w); pick.push(o); if (pick.length >= 8) break; }
      pick.forEach(o => { o.st = "taken"; o.by = t; o.tries = (o.tries || 0) + 1; });
      const orders = pick.map(o => {
        const fd = doc.fd[o.w], rp = fd && fd.real.pos[o.m];
        return Object.assign({}, o, { realQ: rp ? rp.q : 0, realC: rp ? rp.c : 0 });
      });
      const funded = Object.values(doc.fd).map(f => ({ w: f.w, st: f.st, realized: L.r6(f.real.realized), settled: L.r6(f.real.settled), paid: L.r6(f.real.paid) }));
      return { ctl: doc.ctl, orders, funded, ca: L.CA() || null, rules: L.publicRules(), exposure: L.exposure(doc), nextSettle: L.nextSettle(), lastSettle: doc.lastSettle || 0 };
    }, P);
    return out;
  }

  if (req.method !== "POST") throw new L.HttpError(405, "GET or POST");
  const op = body.op;
  return await L.mutate(doc => {
    const t = L.now();
    if (op === "result"){
      const o = doc.q.find(x => x.id === body.id);
      if (!o) throw new L.HttpError(404, "No such order.");
      if (o.st === "done") return { ok: true, dup: true };
      const fd = doc.fd[o.w];
      o.done = t;
      if (!body.ok){ o.st = body.skip ? "skip" : "fail"; o.err = L.clean(body.err || "failed", 160); return { ok: true }; }
      o.st = "done"; o.sig = L.clean(body.sig, 100);
      const rp = fd.real.pos[o.m] || (fd.real.pos[o.m] = { q: 0, c: 0, sym: o.sym });
      if (o.side === "buy"){
        const solIn = Math.max(0, +body.solIn || 0), qty = Math.max(0, +body.qty || 0);
        o.solIn = L.r6(solIn); o.qty = qty;
        rp.q += qty; rp.c = L.r6(rp.c + solIn); fd.real.spent = L.r6(fd.real.spent + solIn);
      } else {
        const solOut = Math.max(0, +body.solOut || 0), sold = Math.min(rp.q, Math.max(0, +body.qty || 0));
        const cost = rp.q > 0 ? rp.c * (sold / rp.q) : 0;
        o.solOut = L.r6(solOut); o.qty = sold;
        fd.real.got = L.r6(fd.real.got + solOut); fd.real.realized = L.r6(fd.real.realized + solOut - cost);
        rp.q -= sold; rp.c = L.r6(rp.c - cost);
        if (rp.q <= 1e-9 || rp.c <= 1e-9) delete fd.real.pos[o.m];
      }
      doc.stats.copied++;
      return { ok: true };
    }
    if (op === "payout"){
      const fd = doc.fd[body.w];
      if (!fd) throw new L.HttpError(404, "No such funded trader.");
      const profit = Math.max(0, +body.profit || 0), amount = Math.max(0, +body.amount || 0);
      fd.real.settled = L.r6(fd.real.settled + profit); fd.real.paid = L.r6(fd.real.paid + amount);
      doc.pay.push({ at: t, w: body.w, profit: L.r6(profit), amount: L.r6(amount), sig: L.clean(body.sig, 100) || null });
      doc.lastSettle = t;
      if (doc.pay.length > 300) doc.pay.splice(0, doc.pay.length - 300);
      return { ok: true };
    }
    if (op === "settled"){ doc.lastSettle = t; return { ok: true }; }
    if (op === "buyback"){
      doc.bb.push({ at: t, sol: L.r6(+body.sol || 0), tokens: +body.tokens || 0, sig: L.clean(body.sig, 100) || null });
      if (doc.bb.length > 200) doc.bb.splice(0, doc.bb.length - 200);
      return { ok: true };
    }
    if (op === "fees"){
      doc.fees.push({ at: t, sol: L.r6(+body.sol || 0), sig: L.clean(body.sig, 100) || null });
      if (doc.fees.length > 200) doc.fees.splice(0, doc.fees.length - 200);
      return { ok: true };
    }
    throw new L.HttpError(400, "Unknown op.");
  }, P);
});
