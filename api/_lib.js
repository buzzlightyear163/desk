// DESK · shared server code: the rules, storage, live quotes, paper fills, the eval engine, funded books,
// the copy queue the worker trades from, sign-in and the http wrapper.
//
// Everything lives in one private Vercel Blob document (desk/desk.json), written with ETag checks so two
// requests can never overwrite each other. Prices are always fetched by the server, never sent by a browser:
//   - coins still on the pump.fun bonding curve: the curve account itself over Solana RPC (virtual reserves)
//   - migrated coins: the deepest SOL pool on DexScreener (pool reserves)
// Fills walk the constant-product curve, so price impact is real, and a 1% fee is taken on every fill.
const crypto = require("crypto");
const fs = require("fs");

/* ===== the rules (keep in sync with CONFIG.rules in index.html and docs.html) ===== */
const RULES = {
  start: 10,        // paper SOL every eval starts with
  target: 30,       // % gain that passes the eval (13 SOL)
  blown: 30,        // % loss that blows the account (7 SOL)
  maxPct: 25,       // max % of equity in one coin (cost basis)
  minTrades: 10,    // closed trades (round trips) needed to pass
  minDays: 2,       // different UTC days with at least one fill
  minCurve: 80,     // Final Stretch = pump.fun bonding curve at or above this %
  fee: 1,           // % fee on every fill
  minTrade: 0.05,   // smallest buy in paper SOL
  cooldownH: 8,     // hours before a new eval after a blown one
  alloc: 0.25,      // real SOL behind each funded trader to start
  split: 80,        // % of weekly realized profit paid to the trader
  buyback: 50       // % of the desk's share that buys back $DESK
};
const DAY = 864e5, HOUR = 36e5;
const TARGET = RULES.start * (1 + RULES.target / 100);
const FLOOR = RULES.start * (1 - RULES.blown / 100);
const SAMPLE_MS = 30 * 60 * 1000;
const WSOL = "So11111111111111111111111111111111111111112";
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const CURVE_K = 30 * 1073000000;     // pump.fun: virtual SOL × virtual tokens, the same on every SOL-paired curve
const CURVE_TOKENS = 793100000;      // pump.fun: real tokens a curve sells before it completes

const env = k => String(process.env[k] || "").trim();
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const CA = () => env("TOKEN_CA");
const DESK_WALLET = () => env("DESK_WALLET");
const RPC = () => {
  if (env("RPC_URL")) return env("RPC_URL");
  const k = env("HELIUS_API_KEY");
  return k ? `https://mainnet.helius-rpc.com/?api-key=${k}` : "https://solana-rpc.publicnode.com";
};

class HttpError extends Error { constructor(status, msg){ super(msg); this.status = status; } }

/* ===== helpers ===== */
const now = () => Date.now();
const r4 = v => Math.round(v * 1e4) / 1e4;
const r6 = v => Math.round(v * 1e6) / 1e6;
const isAddr = s => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(s || ""));
const dayKey = t => new Date(t).toISOString().slice(0, 10);
const clean = (s, n) => String(s || "").replace(/[<>"'`\\]/g, "").trim().slice(0, n);
const cleanImg = s => /^https:\/\/[^\s"'<>]{4,400}$/.test(String(s || "")) ? String(s) : null;
async function getJSON(url, opt = {}, ms = 8000){
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, Object.assign({ signal: c.signal }, opt)); if (!r.ok) throw new Error("HTTP " + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
async function rpc(method, params){
  const j = await getJSON(RPC(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  if (j.error) throw new Error(j.error.message || "rpc error");
  return j.result;
}

/* ===== storage: one private blob, ETag-checked writes ===== */
const PATH = "desk/desk.json";
const pathFor = req => (req && req.query && req.query.sandbox === "1") ? "sandbox/desk.json" : PATH;
const LOCAL = env("DESK_LOCAL_STORE");   // local tests only: a JSON file instead of Blob
const hasStore = () => !!(LOCAL || env("BLOB_READ_WRITE_TOKEN") || env("BLOB_STORE_ID"));
const empty = () => ({ v: 1, seq: 0, ev: {}, w: {}, fd: {}, q: [], log: [], pay: [], bb: [], fees: [],
  ctl: { brake: false, closeAll: 0, maxExposure: 2, alloc: RULES.alloc }, hb: null,
  stats: { started: 0, passed: 0, blown: 0, copied: 0 } });
const MEM = {};
function upgrade(doc){ const e = empty(); Object.keys(e).forEach(k => { if (doc[k] === undefined) doc[k] = e[k]; }); doc.ctl = Object.assign(e.ctl, doc.ctl); return doc; }
async function load(fresh, path = PATH){
  if (!hasStore()) throw new HttpError(503, "The desk opens when storage is connected.");
  const m = MEM[path];
  if (!fresh && m && now() - m.at < 15000) return m;
  if (LOCAL){
    const file = path === PATH ? LOCAL : LOCAL.replace(/\.json$/, ".sandbox.json");
    const doc = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    return (MEM[path] = { doc: upgrade(doc || empty()), etag: doc ? String(doc.seq) : null, at: now() });
  }
  const { get } = require("@vercel/blob");
  const r = await get(path, { access: "private", useCache: false });
  if (!r || r.statusCode !== 200) return (MEM[path] = { doc: empty(), etag: null, at: now() });
  const doc = JSON.parse(await new Response(r.stream).text());
  const etag = String(r.blob.etag || "").replace(/^W\//, "") || null;
  return (MEM[path] = { doc: upgrade(doc), etag, at: now() });
}
async function save(doc, etag, path = PATH){
  doc.seq = (doc.seq || 0) + 1; doc.at = now();
  if (LOCAL){
    const file = path === PATH ? LOCAL : LOCAL.replace(/\.json$/, ".sandbox.json");
    const cur = fs.existsSync(file) ? String(JSON.parse(fs.readFileSync(file, "utf8")).seq) : null;
    if (cur !== etag){ const e = new Error("precondition"); e.conflict = true; throw e; }
    fs.writeFileSync(file, JSON.stringify(doc));
    MEM[path] = { doc, etag: String(doc.seq), at: now() };
    return;
  }
  const { put } = require("@vercel/blob");
  const opts = { access: "private", contentType: "application/json", addRandomSuffix: false, cacheControlMaxAge: 60 };
  if (etag){ opts.allowOverwrite = true; opts.ifMatch = etag; } else opts.allowOverwrite = false;
  try {
    const r = await put(path, JSON.stringify(doc), opts);
    MEM[path] = { doc, etag: r.etag || null, at: r.etag ? now() : 0 };
  } catch (e){
    if (/precondition|already exists|BlobPreconditionFailed/i.test((e && (e.name + " " + e.message)) || "")) e.conflict = true;
    throw e;
  }
}
async function mutate(fn, path = PATH){
  let last = "";
  for (let i = 0; i < 6; i++){
    const { doc, etag } = await load(true, path);
    const out = await fn(doc);
    if (out && out.noWrite) return out;
    try { await save(doc, etag, path); return out; }
    catch (e){ if (!e.conflict) throw e; last = `${e.name}: ${e.message}`; await new Promise(r => setTimeout(r, 80 + Math.random() * 240)); }
  }
  console.error("desk write conflict", path, last);
  throw new HttpError(409, "The desk is busy. Try again.");
}

/* ===== live quotes ===== */
// A quote is a constant-product pair in UI units: vSol (SOL) and vTok (tokens), plus where it comes from.
//   lane "fs"  = on the pump.fun curve at or above minCurve%   lane "mig" = curve complete, trading in a pool
//   lane "low" = on the curve below minCurve% (can be sold, can't be bought in an eval)
const QC = new Map();            // mint -> quote, cached 4s
const LAST_ERR = {};
const META = new Map();          // mint -> {sym, name, img}, filled from pulse/DexScreener/browsers
let SOL = { usd: null, at: 0 };
// Program-derived address without @solana/web3.js: sha256(seeds, bump, program, "ProgramDerivedAddress"),
// taking the first bump (255 down) whose hash is not a point on the ed25519 curve.
const P25519 = (1n << 255n) - 19n;
const modp = x => ((x % P25519) + P25519) % P25519;
function powmod(b, e){ let r = 1n; b = modp(b); while (e > 0n){ if (e & 1n) r = r * b % P25519; b = b * b % P25519; e >>= 1n; } return r; }
const D25519 = modp(-121665n * powmod(121666n, P25519 - 2n));
function onCurve(bytes){
  let y = 0n; for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  y = modp(y);
  const y2 = y * y % P25519, u = modp(y2 - 1n), v = modp(D25519 * y2 + 1n);
  const x2 = u * powmod(v, P25519 - 2n) % P25519;
  return x2 === 0n || powmod(x2, (P25519 - 1n) / 2n) === 1n;
}
function b58enc(buf){
  let n = BigInt("0x" + (Buffer.from(buf).toString("hex") || "0")), out = "";
  while (n > 0n){ out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const x of buf){ if (x === 0) out = "1" + out; else break; }
  return out;
}
function findPda(seeds, programId){
  const prog = b58(programId);
  for (let bump = 255; bump >= 0; bump--){
    const h = crypto.createHash("sha256");
    seeds.forEach(sd => h.update(sd)); h.update(Buffer.from([bump])); h.update(prog); h.update(Buffer.from("ProgramDerivedAddress"));
    const out = h.digest();
    if (!onCurve(out)) return b58enc(out);
  }
  throw new Error("no PDA");
}
function curvePda(mint){
  const m = b58(mint); if (m.length !== 32) throw new Error("bad mint");
  return findPda([Buffer.from("bonding-curve"), m], PUMP);
}
function readCurve(b64){
  const b = Buffer.from(b64, "base64");
  if (b.length < 49) return null;
  const u = o => Number(b.readBigUInt64LE(o));
  return { vTok: u(8) / 1e6, vSol: u(16) / 1e9, rTok: u(24) / 1e6, rSol: u(32) / 1e9, complete: b[48] === 1 };
}
// A curve quoted in something other than SOL has a different reserve product. Pricing it as SOL would be off many times over.
function solCurve(c){ return !!c && c.vSol > 0 && c.vTok > 0 && Math.abs(c.vSol * c.vTok / CURVE_K - 1) < 0.03; }
function remember(mint, m){
  if (!isAddr(mint) || !m) return;
  const cur = META.get(mint) || {};
  META.set(mint, { sym: clean(m.sym || cur.sym, 16), name: clean(m.name || cur.name, 48), img: cleanImg(m.img) || cur.img || null });
}
async function solUsd(){
  if (SOL.usd && now() - SOL.at < 120000) return SOL.usd;
  try {
    const j = await getJSON(`https://api.dexscreener.com/tokens/v1/solana/${WSOL}`); let best = 0;
    (Array.isArray(j) ? j : []).forEach(p => { const l = (p.liquidity && p.liquidity.usd) || 0; if (p.baseToken.address === WSOL && /USD/.test(p.quoteToken.symbol) && l > best){ best = l; SOL = { usd: +p.priceUsd, at: now() }; } });
  } catch (e){}
  return SOL.usd || 140;
}
async function quotes(mints){
  const want = [...new Set(mints.filter(isAddr))];
  const stale = want.filter(m => !QC.has(m) || now() - QC.get(m).at > 4000);
  if (env("DESK_MOCK_QUOTES")){                      // local tests only
    const mock = JSON.parse(fs.readFileSync(env("DESK_MOCK_QUOTES"), "utf8"));
    stale.forEach(m => QC.set(m, mock[m] ? Object.assign({ mint: m, at: now() }, mock[m]) : { mint: m, missing: true, at: now() }));
  } else if (stale.length){
    const curves = {};
    for (let i = 0; i < stale.length; i += 100){
      const chunk = stale.slice(i, i + 100);
      try {
        const pdas = chunk.map(m => { try { return curvePda(m); } catch (e){ LAST_ERR.pda = String(e && e.message || e).slice(0, 200); return null; } });
        const ok = chunk.filter((m, k) => pdas[k]);
        const r = await rpc("getMultipleAccounts", [pdas.filter(Boolean), { encoding: "base64", commitment: "confirmed" }]);
        (r.value || []).forEach((a, k) => { if (a && a.owner === PUMP && a.data) curves[ok[k]] = readCurve(a.data[0]); });
      } catch (e){ LAST_ERR.rpc = String(e && e.message || e).slice(0, 200); chunk.forEach(m => { curves[m] = QC.has(m) ? "keep" : "err"; }); }
    }
    const pools = stale.filter(m => curves[m] && curves[m] !== "keep" && curves[m].complete);
    const poolQ = {};
    for (let i = 0; i < pools.length; i += 30){
      const chunk = pools.slice(i, i + 30);
      try {
        const j = await getJSON(`https://api.dexscreener.com/tokens/v1/solana/${chunk.join(",")}`);
        (Array.isArray(j) ? j : []).forEach(p => {
          const m = p.baseToken && p.baseToken.address, L = p.liquidity || {};
          if (!chunk.includes(m) || !p.quoteToken || p.quoteToken.address !== WSOL || !(L.base > 0) || !(L.quote > 0)) return;
          if (!poolQ[m] || L.quote > poolQ[m].vSol) poolQ[m] = { vSol: +L.quote, vTok: +L.base, dex: p.dexId, pair: p.pairAddress };
          remember(m, { sym: p.baseToken.symbol, name: p.baseToken.name, img: p.info && p.info.imageUrl });
        });
      } catch (e){ chunk.forEach(m => { if (QC.has(m)) poolQ[m] = "keep"; }); }
    }
    stale.forEach(m => {
      const c = curves[m];
      if (c === "keep" || poolQ[m] === "keep") return;               // RPC/DexScreener hiccup: keep the last quote
      if (c === "err"){ QC.set(m, { mint: m, missing: true, rpcError: true, at: now() - 3000 }); return; }
      if (!c){ QC.set(m, { mint: m, missing: true, notPump: true, at: now() }); return; }
      if (!c.complete){
        if (!solCurve(c)){ QC.set(m, { mint: m, missing: true, notSol: true, at: now() }); return; }
        const prog = Math.max(0, Math.min(100, (1 - c.rTok / CURVE_TOKENS) * 100));
        QC.set(m, { mint: m, kind: "curve", vSol: c.vSol, vTok: c.vTok, prog: r4(prog), lane: prog >= RULES.minCurve ? "fs" : "low", at: now() });
      } else if (poolQ[m]){
        QC.set(m, Object.assign({ mint: m, kind: "pool", prog: 100, lane: "mig", at: now() }, poolQ[m]));
      } else QC.set(m, { mint: m, missing: true, migrating: true, at: now() });
    });
  }
  const px = {};
  want.forEach(m => { const q = QC.get(m); if (q && !q.missing && q.vSol > 0 && q.vTok > 0) px[m] = Object.assign({}, q, META.get(m) || {}, { spot: q.vSol / q.vTok }); });
  return { px, raw: Object.fromEntries(want.map(m => [m, QC.get(m) || null])) };
}

/* ===== paper fills on the constant-product curve, with the fee ===== */
function fillBuy(sol, q){
  const net = sol * (1 - RULES.fee / 100), k = q.vSol * q.vTok;
  const qty = q.vTok - k / (q.vSol + net), spot = q.vSol / q.vTok;
  return { qty, avg: sol / qty, spot, impact: ((net / qty) / spot - 1) * 100 };
}
function fillSell(qty, q){
  const k = q.vSol * q.vTok, gross = q.vSol - k / (q.vTok + qty), spot = q.vSol / q.vTok;
  const sol = gross * (1 - RULES.fee / 100);
  return { sol, spot, impact: qty > 0 ? (1 - gross / (qty * spot)) * 100 : 0 };
}
// A position is worth what selling it right now would return (impact and fee included).
// No quote for 30+ minutes (pulled, rugged, stuck migrating) counts as zero.
function posValue(pos, px){
  const fresh = px[pos.m];
  const old = pos.lq && now() - (pos.lqAt || 0) < 30 * 60 * 1000 ? pos.lq : null;
  const q = fresh || old;
  if (!q) return { val: 0, spot: 0, stale: true };
  const f = fillSell(pos.q, q);
  return { val: f.sol, spot: f.spot, stale: !fresh };
}
function remark(pos, q){ if (q){ pos.lq = { vSol: q.vSol, vTok: q.vTok }; pos.lqAt = now(); pos.lane = q.lane; } }

/* ===== books: an eval, a funded book and the training lane all use the same shape ===== */
const newBook = (t) => ({ cash: RULES.start, pos: {}, tr: [], eq: [[t, RULES.start]], lo: RULES.start, hi: RULES.start, eqNow: RULES.start, n: 0, closed: 0, days: [] });
function equityOf(b, px){
  let eq = b.cash;
  Object.values(b.pos).forEach(pos => { eq += posValue(pos, px).val; remark(pos, px[pos.m]); });
  return eq;
}
// One fill on a book. Throws HttpError with a plain reason when a rule says no. Returns the fill record.
function fill(b, side, mint, amount, px, meta){
  const R = RULES, t = now(), q = px[mint];
  if (side === "buy"){
    const sol = +amount;
    if (!isFinite(sol) || sol < R.minTrade) throw new HttpError(400, `The smallest buy is ${R.minTrade} SOL.`);
    if (!q) throw new HttpError(400, "No live quote for this coin right now. Try again in a moment.");
    if (q.lane === "low") throw new HttpError(400, `Only Final Stretch (curve ${R.minCurve}%+) and Migrated coins count. This one is at ${q.prog.toFixed(1)}%.`);
    if (sol > b.cash + 1e-9) throw new HttpError(400, `You have ${b.cash.toFixed(2)} SOL in cash.`);
    const eq = equityOf(b, px);
    const pos = b.pos[mint] || { m: mint, q: 0, c: 0 };
    const room = eq * R.maxPct / 100 - pos.c;
    if (sol > room + 1e-9) throw new HttpError(400, `Max ${R.maxPct}% of equity in one coin. You can add ${Math.max(0, room).toFixed(2)} SOL more here.`);
    const f = fillBuy(sol, q);
    Object.assign(pos, { sym: meta.sym, name: meta.name, img: meta.img });
    pos.q += f.qty; pos.c = r4(pos.c + sol); remark(pos, q);
    b.pos[mint] = pos; b.cash = r4(b.cash - sol);
    const rec = { t, s: "b", m: mint, sym: meta.sym, sol: r4(sol), q: f.qty, px: f.avg, imp: r4(f.impact), lane: q.lane };
    b.tr.push(rec); stamp(b, t);
    return rec;
  }
  const pos = b.pos[mint];
  if (!pos) throw new HttpError(400, "You don't hold this coin.");
  const frac = Math.min(1, Math.max(0, +amount || 0));
  if (!(frac > 0)) throw new HttpError(400, "Pick how much to sell.");
  const all = frac >= 0.999, qty = all ? pos.q : pos.q * frac;
  const quote = q || (pos.lq && now() - (pos.lqAt || 0) < 30 * 60 * 1000 ? pos.lq : null);
  const f = quote ? fillSell(qty, quote) : { sol: 0, spot: 0, impact: 100 };
  const cost = all ? pos.c : pos.c * frac;
  b.cash = r4(b.cash + f.sol);
  const rec = { t, s: "s", m: mint, sym: pos.sym, sol: r4(f.sol), q: qty, frac: r4(all ? 1 : frac), px: f.spot, imp: r4(f.impact), pnl: r4(f.sol - cost) };
  b.tr.push(rec);
  if (all){ delete b.pos[mint]; b.closed++; } else { pos.q -= qty; pos.c = r4(pos.c - cost); remark(pos, q); }
  stamp(b, t);
  return rec;
}
function stamp(b, t){
  b.n++; const d = dayKey(t); if (!b.days.includes(d)) b.days.push(d);
  if (b.tr.length > 300) b.tr.splice(0, b.tr.length - 300);
}
function sample(b, eq, force){
  const t = now(); b.eqNow = r4(eq); b.markAt = t;
  if (eq < b.lo) b.lo = r4(eq); if (eq > b.hi) b.hi = r4(eq);
  const last = b.eq[b.eq.length - 1];
  if (force || !last || t - last[0] >= SAMPLE_MS){ b.eq.push([t, r4(eq)]); if (b.eq.length > 500) b.eq.splice(1, 1); return true; }
  return false;
}

/* ===== the eval engine ===== */
const passReady = b => b.closed >= RULES.minTrades && b.days.length >= RULES.minDays;
function markEval(doc, ev, px, force){
  if (ev.st !== "live") return false;
  const eq = equityOf(ev, px);
  let changed = sample(ev, eq, force);
  if (eq <= FLOOR + 1e-9){ closeEval(doc, ev, "blown", `Equity hit ${FLOOR.toFixed(2)} SOL`, eq); changed = true; }
  else if (eq >= TARGET - 1e-9 && passReady(ev)){ closeEval(doc, ev, "pass", `Hit ${TARGET.toFixed(2)} SOL with ${ev.closed} closed trades over ${ev.days.length} days`, eq); changed = true; }
  return changed;
}
function closeEval(doc, ev, st, why, eq){
  const t = now();
  ev.st = st; ev.why = why; ev.done = t; ev.eqNow = r4(eq); ev.eq.push([t, r4(eq)]);
  const W = doc.w[ev.w] || (doc.w[ev.w] = { ev: [] });
  if (st === "blown"){ doc.stats.blown++; W.cool = t + RULES.cooldownH * HOUR; }
  if (st === "pass"){ doc.stats.passed++; fund(doc, ev.w, ev.id); }
}
// A pass opens a funded book: a fresh 10 SOL notional book whose every fill the desk copies with real SOL.
function fund(doc, w, evId){
  const cur = doc.fd[w];
  if (cur && cur.st === "live") return cur;
  const t = now(), alloc = +doc.ctl.alloc || RULES.alloc;
  doc.fd[w] = Object.assign(newBook(t), { w, st: "live", since: t, from: evId, alloc, round: ((cur && cur.round) || 0) + 1,
    real: { pos: {}, spent: 0, got: 0, realized: 0, settled: 0, paid: 0 } });
  return doc.fd[w];
}
function markFunded(doc, fd, px, force){
  if (fd.st !== "live") return false;
  const eq = equityOf(fd, px);
  let changed = sample(fd, eq, force);
  if (eq <= FLOOR + 1e-9){
    fd.st = "closed"; fd.why = `Funded book hit ${FLOOR.toFixed(2)} SOL`; fd.done = now(); changed = true;
    Object.keys(fd.real.pos).forEach(m => enqueue(doc, fd, { side: "sell", m, frac: 1, why: "funded book closed" }));
  }
  return changed;
}

/* ===== the copy queue: the worker trades these with real SOL from the desk wallet ===== */
const ratio = fd => (fd.alloc || RULES.alloc) / RULES.start;
// Real SOL at work: cost basis of every open real position plus every buy still waiting for the worker.
const pendingBuys = doc => doc.q.filter(o => o.side === "buy" && (o.st === "new" || o.st === "taken")).reduce((a, o) => a + (o.sol || 0), 0);
const exposure = doc => r4(Object.values(doc.fd).reduce((a, f) => a + Object.values((f.real && f.real.pos) || {}).reduce((s, p) => s + (p.c || 0), 0), 0) + pendingBuys(doc));
function enqueue(doc, fd, o){
  const t = now(), id = t.toString(36) + crypto.randomBytes(3).toString("hex");
  const meta = (fd.pos[o.m] || {}).sym ? fd.pos[o.m] : (META.get(o.m) || {});
  const order = { id, at: t, w: fd.w, m: o.m, sym: meta.sym || "", side: o.side, st: "new", why: o.why || null };
  if (o.side === "buy"){
    order.sol = r6(o.sol * ratio(fd));
    if (doc.ctl.brake){ order.st = "held"; order.err = "Brake on: buys are paused."; }
    else if (order.sol < 0.001){ order.st = "skip"; order.err = "Too small to copy."; }
    else if (exposure(doc) + order.sol > (+doc.ctl.maxExposure || 0) + 1e-9){ order.st = "skip"; order.err = "Desk exposure cap reached."; }
  } else {
    order.frac = r4(o.frac);
    // The worker reads the desk's real amount when it gets to this order, so a sell that lands before its buy
    // has been copied still goes through in order. Only skip when there is nothing held and nothing on the way.
    const rp = fd.real.pos[o.m];
    const coming = doc.q.some(x => x.w === fd.w && x.m === o.m && x.side === "buy" && (x.st === "new" || x.st === "taken"));
    if ((!rp || !(rp.q > 0)) && !coming){ order.st = "skip"; order.err = "The desk holds none of this for the trader."; }
  }
  doc.q.push(order);
  if (doc.q.length > 400){ const keep = doc.q.filter(x => x.st === "new" || x.st === "taken"); const done = doc.q.filter(x => !(x.st === "new" || x.st === "taken")).slice(-300); doc.q = done.concat(keep).sort((a, b) => a.at - b.at); }
  return order;
}

/* ===== views sent to the browser ===== */
function bookView(b, px){
  const pos = Object.values(b.pos).map(p => {
    const v = posValue(p, px);
    return { m: p.m, sym: p.sym, name: p.name, img: p.img, q: p.q, c: r4(p.c), val: r4(v.val), px: v.spot, pnl: p.c > 0 ? r4((v.val / p.c - 1) * 100) : 0, stale: v.stale, lane: p.lane || null };
  }).sort((a, b) => b.val - a.val);
  const eq = b.eqNow != null ? b.eqNow : b.cash;
  return { cash: r4(b.cash), eq, pnl: r4((eq / RULES.start - 1) * 100), lo: b.lo, hi: b.hi, n: b.n, closed: b.closed, days: b.days.length, eqs: b.eq, pos, tr: b.tr.slice(-60).reverse() };
}
function evalSummary(ev){
  const eq = ev.eqNow != null ? ev.eqNow : ev.cash;
  return { id: ev.id, w: ev.w, at: ev.at, st: ev.st, why: ev.why || null, done: ev.done || null, eq, pnl: r4((eq / RULES.start - 1) * 100), closed: ev.closed, days: ev.days.length, n: ev.n, open: Object.keys(ev.pos).length };
}
function evalDetail(ev, px){ return Object.assign(evalSummary(ev), bookView(ev, px), { ready: passReady(ev) }); }
function fundedPublic(fd){
  const eq = fd.eqNow != null ? fd.eqNow : fd.cash;
  const open = Object.values(fd.real.pos).reduce((a, p) => a + (p.c || 0), 0);
  return { w: fd.w, st: fd.st, since: fd.since, done: fd.done || null, why: fd.why || null, alloc: fd.alloc, round: fd.round || 1,
    eq, pnl: r4((eq / RULES.start - 1) * 100), n: fd.n, real: { open: r4(open), realized: r4(fd.real.realized), paid: r4(fd.real.paid), unsettled: r4(fd.real.realized - fd.real.settled) } };
}
function publicRules(){ return Object.assign({}, RULES, { targetSol: TARGET, floorSol: FLOOR }); }
function nextSettle(t = now()){ const d = new Date(t); const add = (8 - d.getUTCDay()) % 7 || 7; return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add, 0, 5); }

/* ===== sign-in: the wallet signs a message, never a transaction ===== */
function b58(s){
  let n = 0n; for (const c of s){ const i = B58.indexOf(c); if (i < 0) throw new HttpError(400, "Bad address"); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  const body = n === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  let lead = 0; for (const c of s){ if (c === "1") lead++; else break; }
  return Buffer.concat([Buffer.alloc(lead), body]);
}
function verifySig(wallet, msg, sigB64){
  const pub = b58(wallet); if (pub.length !== 32) throw new HttpError(400, "Bad wallet");
  const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub]), format: "der", type: "spki" });
  const sig = Buffer.from(String(sigB64 || ""), "base64");
  if (sig.length !== 64) throw new HttpError(400, "Bad signature");
  return crypto.verify(null, Buffer.from(msg, "utf8"), key, sig);
}
const SECRET = () => env("DESK_SECRET") || env("BLOB_READ_WRITE_TOKEN") || env("BLOB_STORE_ID") || "desk-local-dev";
function makeToken(w){ const exp = now() + 3 * DAY; const body = `${w}.${exp}`; return body + "." + crypto.createHmac("sha256", SECRET()).update(body).digest("base64url"); }
function readToken(tok){
  const [w, exp, mac] = String(tok || "").split(".");
  if (!w || !exp || !mac) throw new HttpError(401, "Connect your wallet again.");
  const good = crypto.createHmac("sha256", SECRET()).update(`${w}.${exp}`).digest("base64url");
  if (mac.length !== good.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(good))) throw new HttpError(401, "Connect your wallet again.");
  if (+exp < now()) throw new HttpError(401, "Your sign-in expired. Connect again.");
  return w;
}
const safeEq = (a, b) => { a = Buffer.from(String(a || "")); b = Buffer.from(String(b || "")); return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b); };

/* ===== desk wallet ===== */
let BAL = null;
async function deskBalance(){
  const w = DESK_WALLET();
  if (!isAddr(w)) return { wallet: null, sol: null };
  if (BAL && BAL.w === w && now() - BAL.at < 30000) return BAL.v;
  let v = { wallet: w, sol: null };
  try { const r = await rpc("getBalance", [w, { commitment: "confirmed" }]); v.sol = r4(r.value / 1e9); } catch (e){}
  BAL = { w, at: now(), v };
  return v;
}

/* ===== http ===== */
function handle(fn){
  return async (req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    try {
      let body = req.body;
      if (typeof body === "string"){ try { body = JSON.parse(body); } catch (e){ body = {}; } }
      const out = await fn(req, res, body || {});
      if (!res.headersSent) res.status(200).send(JSON.stringify(out));
    } catch (e){
      const st = e.status || 500;
      if (st === 500) console.error(e);
      res.setHeader("cache-control", "no-store");
      res.status(st).send(JSON.stringify({ error: st === 500 ? "Something went wrong on the desk. Try again." : e.message, storage: hasStore() }));
    }
  };
}

module.exports = { solCurve, LAST_ERR, curvePda, RULES, TARGET, FLOOR, DAY, HOUR, HttpError, now, r4, r6, isAddr, dayKey, clean, cleanImg, getJSON, rpc, env, CA, DESK_WALLET,
  pathFor, hasStore, load, mutate, quotes, remember, META, solUsd, fillBuy, fillSell, posValue, equityOf, newBook, fill, sample,
  passReady, markEval, closeEval, fund, markFunded, enqueue, exposure, ratio, bookView, evalSummary, evalDetail, fundedPublic, publicRules, nextSettle,
  verifySig, makeToken, readToken, safeEq, deskBalance, handle };
