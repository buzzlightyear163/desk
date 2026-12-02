// POST /api/start {token} — opens an eval: 10 paper SOL. Free. A blown eval locks the wallet for 8 hours.
const crypto = require("crypto");
const L = require("./_lib");

module.exports = L.handle(async (req, res, body) => {
  if (req.method !== "POST") throw new L.HttpError(405, "POST only");
  res.setHeader("cache-control", "no-store");
  const w = L.readToken(body.token);
  const ev = await L.mutate(doc => {
    const W = doc.w[w] || (doc.w[w] = { ev: [] });
    const live = W.ev.map(id => doc.ev[id]).find(e => e && e.st === "live");
    if (live) return live;
    if (doc.fd[w] && doc.fd[w].st === "live") throw new L.HttpError(400, "You're already funded. Trade the funded book.");
    if (W.cool && W.cool > L.now()){
      const h = Math.ceil((W.cool - L.now()) / 6e4);
      throw new L.HttpError(400, `Cooldown after a blown eval. Next eval in ${Math.floor(h / 60)}h ${h % 60}m.`);
    }
    const t = L.now(), id = t.toString(36) + crypto.randomBytes(3).toString("hex");
    const e = Object.assign(L.newBook(t), { id, w, at: t, st: "live" });
    doc.ev[id] = e; W.ev.push(id); doc.stats.started++;
    return e;
  }, L.pathFor(req));
  return { current: L.evalDetail(ev, {}) };
});
