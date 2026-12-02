// POST /api/auth {w, msg, sig} — connect with a wallet signature. A message only: never a transaction, never a fee.
const L = require("./_lib");

module.exports = L.handle(async (req, res, body) => {
  if (req.method !== "POST") throw new L.HttpError(405, "POST only");
  res.setHeader("cache-control", "no-store");
  const w = String(body.w || "").trim(), msg = String(body.msg || "");
  if (!L.isAddr(w)) throw new L.HttpError(400, "That is not a Solana wallet address.");
  const m = msg.match(/^Sign in to DESK\nWallet: ([1-9A-HJ-NP-Za-km-z]{32,44})\nIssued: (\d{13})\nThis signs a message only\. No transaction, no fee\.$/);
  if (!m || m[1] !== w) throw new L.HttpError(400, "Unexpected sign-in message.");
  if (Math.abs(L.now() - +m[2]) > 10 * 60 * 1000) throw new L.HttpError(400, "That signature is too old. Sign again.");
  if (!L.verifySig(w, msg, body.sig)) throw new L.HttpError(401, "The signature doesn't match this wallet.");
  return { token: L.makeToken(w), w };
});
