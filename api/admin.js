// /api/admin — the owner's controls (ADMIN_KEY). The brake pauses every new real buy; sells still go through
// so the desk can get out. "closeall" queues a sell of every real position the desk holds.
//   GET  ?key=   the desk as the owner sees it
//   POST {key, op:"brake"|"release"|"closeall"|"cap"|"alloc"|"revoke", value?, w?}
const L = require("./_lib");

module.exports = L.handle(async (req, res, body) => {
  res.setHeader("cache-control", "no-store");
  const key = L.env("ADMIN_KEY");
  const given = req.method === "GET" ? req.query.key : body.key;
  if (!key || !L.safeEq(given, key)) throw new L.HttpError(401, "Wrong admin key.");
  const P = L.pathFor(req);
  if (req.method === "GET"){
    const { doc } = await L.load(true, P);
    return { ctl: doc.ctl, exposure: L.exposure(doc), hb: doc.hb, queue: doc.q.slice(-80).reverse(), funded: Object.values(doc.fd).map(f => Object.assign(L.fundedPublic(f), { realPos: f.real.pos })), deskWallet: L.DESK_WALLET() || null };
  }
  return await L.mutate(doc => {
    const op = body.op;
    if (op === "brake"){ doc.ctl.brake = true; doc.q.forEach(o => { if (o.st === "new" && o.side === "buy"){ o.st = "held"; o.err = "Brake on: buys are paused."; } }); }
    else if (op === "release"){ doc.ctl.brake = false; }
    else if (op === "closeall"){
      doc.ctl.brake = true;
      Object.values(doc.fd).forEach(fd => Object.keys(fd.real.pos).forEach(m => L.enqueue(doc, fd, { side: "sell", m, frac: 1, why: "close all" })));
    }
    else if (op === "cap"){ const v = +body.value; if (!(v >= 0 && v <= 10000)) throw new L.HttpError(400, "Cap must be 0–10000 SOL."); doc.ctl.maxExposure = v; }
    else if (op === "alloc"){ const v = +body.value; if (!(v > 0 && v <= 25)) throw new L.HttpError(400, "Allocation must be above 0 and at most 25 SOL."); doc.ctl.alloc = v; }
    else if (op === "revoke"){
      const fd = doc.fd[body.w];
      if (!fd || fd.st !== "live") throw new L.HttpError(404, "No live funded trader with that wallet.");
      fd.st = "closed"; fd.why = L.clean(body.value || "Closed by the desk", 120); fd.done = L.now();
      Object.keys(fd.real.pos).forEach(m => L.enqueue(doc, fd, { side: "sell", m, frac: 1, why: "revoked" }));
    }
    else throw new L.HttpError(400, "Unknown op.");
    return { ok: true, ctl: doc.ctl };
  }, P);
});
