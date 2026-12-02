// DESK worker — the only thing that ever holds the desk wallet's key.
//
// Every few seconds it asks the site for the next copy orders (trades funded traders made on their books),
// and makes the same trade with real SOL from the desk wallet, sized to the trader's allocation:
//   buy  -> SOL -> coin through Jupiter (PumpPortal as fallback for coins still on the curve)
//   sell -> the same fraction of what the desk holds for that trader -> SOL
// Once a week (Monday 00:05 UTC) it pays each funded trader 80% of their new realized profit from the desk
// wallet and buys back $DESK with part of the desk's share. It can also claim pump.fun creator fees into the
// desk wallet. Every transaction is posted back to the site, so the whole desk is public on Solscan.
//
// Safety: the key only lives in this process's environment (DESK_KEY). The brake on the site pauses every
// buy; MAX_ORDER_SOL caps a single buy; MIN_RESERVE_SOL is never spent; BRAKE=1 here stops buys too.
const {
  Connection, Keypair, PublicKey, VersionedTransaction, Transaction, SystemProgram, TransactionInstruction, LAMPORTS_PER_SOL
} = require("@solana/web3.js");

const env = (k, d = "") => String(process.env[k] ?? d).trim();
const SITE = env("DESK_URL").replace(/\/+$/, "");
const WORKER_KEY = env("WORKER_KEY");
const RPC = env("RPC_URL") || (env("HELIUS_API_KEY") ? `https://mainnet.helius-rpc.com/?api-key=${env("HELIUS_API_KEY")}` : "https://api.mainnet-beta.solana.com");
const POLL_MS = Math.max(1500, +env("POLL_MS", "3000"));
const SLIPPAGE_BPS = Math.min(5000, Math.max(50, +env("MAX_SLIPPAGE_BPS", "1500")));
const MIN_RESERVE = +env("MIN_RESERVE_SOL", "0.05");
const MAX_ORDER = +env("MAX_ORDER_SOL", "1");
const PRIORITY_MAX = Math.round(+env("PRIORITY_MAX_SOL", "0.0015") * LAMPORTS_PER_SOL);
const ON = k => /^(1|true|yes|on)$/i.test(env(k));
const SPLIT = +env("SPLIT_PCT", "80"), BUYBACK_PCT = +env("BUYBACK_PCT", "50");
const WSOL = "So11111111111111111111111111111111111111112";
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const JUP = env("JUPITER_URL", "https://lite-api.jup.ag/swap/v1");

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function fail(msg){ console.error("DESK worker can't start: " + msg); process.exit(1); }

/* ----- the key: base58 (Phantom "export private key") or a JSON array (solana-keygen) ----- */
function parseKey(s){
  if (!s) fail("DESK_KEY is not set.");
  if (s.startsWith("[")) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(s)));
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n; for (const c of s){ const i = A.indexOf(c); if (i < 0) fail("DESK_KEY has a character that isn't base58."); n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = "0" + hex;
  let bytes = Buffer.from(hex, "hex"); let lead = 0; for (const c of s){ if (c === "1") lead++; else break; }
  bytes = Buffer.concat([Buffer.alloc(lead), bytes]);
  if (bytes.length !== 64) fail("DESK_KEY should be a 64-byte secret key.");
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

if (!SITE) fail("DESK_URL is not set (your site, e.g. https://desk.fun).");
if (!WORKER_KEY) fail("WORKER_KEY is not set (the same value as on Vercel).");
const KP = parseKey(env("DESK_KEY"));
const ME = KP.publicKey, ME58 = ME.toBase58();
const conn = new Connection(RPC, { commitment: "confirmed" });

/* ----- site ----- */
async function site(method, body, query = ""){
  const r = await fetch(`${SITE}/api/worker${query}`, {
    method, headers: { "content-type": "application/json", "x-worker-key": WORKER_KEY },
    body: method === "POST" ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`site ${r.status}: ${j.error || "no answer"}`);
  return j;
}

/* ----- chain helpers ----- */
const solBalance = async () => (await conn.getBalance(ME, "confirmed")) / LAMPORTS_PER_SOL;
async function tokenHolding(mint){
  let amount = 0n, decimals = 6, accounts = [];
  for (const programId of TOKEN_PROGRAMS){
    const r = await conn.getParsedTokenAccountsByOwner(ME, { mint: new PublicKey(mint), programId: new PublicKey(programId) }).catch(() => ({ value: [] }));
    r.value.forEach(a => {
      const info = a.account.data.parsed.info, ta = info.tokenAmount;
      amount += BigInt(ta.amount); decimals = ta.decimals; accounts.push({ pubkey: a.pubkey, programId, amount: BigInt(ta.amount) });
    });
  }
  return { amount, decimals, accounts };
}
async function sendSigned(tx, lastValidBlockHeight){
  tx.sign([KP]);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  const bh = lastValidBlockHeight ? { signature: sig, blockhash: tx.message.recentBlockhash, lastValidBlockHeight } : sig;
  const c = await conn.confirmTransaction(bh, "confirmed");
  if (c.value && c.value.err) throw new Error("transaction failed on chain: " + JSON.stringify(c.value.err) + " " + sig);
  return sig;
}
// SOL that actually moved for the desk wallet in a transaction (fee added back, so it's the swap's own amount)
async function solDelta(sig){
  for (let i = 0; i < 6; i++){
    const t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
    if (t && t.meta){
      const keys = t.transaction.message.staticAccountKeys || t.transaction.message.accountKeys;
      const idx = keys.findIndex(k => k.toBase58() === ME58);
      return (t.meta.postBalances[idx] - t.meta.preBalances[idx] + (idx === 0 ? t.meta.fee : 0)) / LAMPORTS_PER_SOL;
    }
    await sleep(1500);
  }
  return null;
}

/* ----- swaps: Jupiter first, PumpPortal for coins Jupiter can't route yet ----- */
async function jupSwap(inputMint, outputMint, amount){
  const q = await fetch(`${JUP}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${SLIPPAGE_BPS}&restrictIntermediateTokens=true`).then(r => r.json());
  if (!q || q.error || !q.outAmount) throw new Error("no Jupiter route: " + ((q && (q.error || q.errorCode)) || "empty quote"));
  const s = await fetch(`${JUP}/swap`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    quoteResponse: q, userPublicKey: ME58, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, dynamicSlippage: true,
    prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: PRIORITY_MAX, priorityLevel: "veryHigh" } }
  }) }).then(r => r.json());
  if (!s.swapTransaction) throw new Error("Jupiter swap failed: " + (s.error || "no transaction"));
  const tx = VersionedTransaction.deserialize(Buffer.from(s.swapTransaction, "base64"));
  return sendSigned(tx, s.lastValidBlockHeight);
}
async function pumpPortalSwap(action, mint, amount, denominatedInSol){
  const r = await fetch("https://pumpportal.fun/api/trade-local", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    publicKey: ME58, action, mint, amount, denominatedInSol: denominatedInSol ? "true" : "false", slippage: Math.round(SLIPPAGE_BPS / 100), priorityFee: PRIORITY_MAX / LAMPORTS_PER_SOL / 2, pool: "auto"
  }) });
  if (r.status !== 200) throw new Error("PumpPortal " + r.status + ": " + (await r.text()).slice(0, 120));
  const tx = VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer()));
  return sendSigned(tx);
}
async function swap(dir, mint, amountRaw, uiAmount){
  try { return await (dir === "buy" ? jupSwap(WSOL, mint, amountRaw) : jupSwap(mint, WSOL, amountRaw)); }
  catch (e){
    log("  jupiter:", e.message, "→ trying PumpPortal");
    return await pumpPortalSwap(dir, mint, uiAmount, dir === "buy");
  }
}
// Close empty token accounts so their rent (~0.002 SOL each) comes back to the desk.
async function closeEmpty(mint){
  const h = await tokenHolding(mint);
  const empty = h.accounts.filter(a => a.amount === 0n);
  if (!empty.length || h.amount > 0n) return;
  const tx = new Transaction();
  empty.forEach(a => tx.add(new TransactionInstruction({ programId: new PublicKey(a.programId), data: Buffer.from([9]),
    keys: [{ pubkey: a.pubkey, isSigner: false, isWritable: true }, { pubkey: ME, isSigner: false, isWritable: true }, { pubkey: ME, isSigner: true, isWritable: false }] })));
  tx.feePayer = ME; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash; tx.sign(KP);
  await conn.sendRawTransaction(tx.serialize()).catch(() => {});
}

/* ----- one copy order ----- */
async function runOrder(o, ctl){
  const tag = `${o.side.toUpperCase()} ${o.sym || o.m.slice(0, 6)} for ${o.w.slice(0, 4)}…`;
  try {
    if (o.side === "buy"){
      if (ctl.brake || ON("BRAKE")) return site("POST", { op: "result", id: o.id, ok: false, skip: true, err: "Brake on: buys are paused." });
      if (!(o.sol > 0)) return site("POST", { op: "result", id: o.id, ok: false, skip: true, err: "Nothing to buy." });
      if (o.sol > MAX_ORDER) return site("POST", { op: "result", id: o.id, ok: false, skip: true, err: `Above MAX_ORDER_SOL (${MAX_ORDER}).` });
      const bal = await solBalance();
      if (bal - o.sol < MIN_RESERVE) return site("POST", { op: "result", id: o.id, ok: false, err: `Desk wallet too low (${bal.toFixed(3)} SOL).` });
      const before = await tokenHolding(o.m);
      const sig = await swap("buy", o.m, Math.floor(o.sol * LAMPORTS_PER_SOL), o.sol);
      let after = before; for (let i = 0; i < 5 && after.amount === before.amount; i++){ await sleep(1200); after = await tokenHolding(o.m); }
      const qty = Number(after.amount - before.amount) / 10 ** after.decimals;
      log("  done", tag, o.sol, "SOL →", qty.toFixed(2), "tokens", sig);
      // cost = the exact SOL swapped in; network fees and token-account rent are the desk's, not the trader's
      return site("POST", { op: "result", id: o.id, ok: true, sig, solIn: o.sol, qty });
    }
    // sell the same fraction of what the desk holds for this trader (never more than the wallet really has)
    const h = await tokenHolding(o.m);
    const want = o.frac >= 0.999 ? o.realQ : o.realQ * o.frac;
    const ui = Math.min(want, Number(h.amount) / 10 ** h.decimals);
    if (!(ui > 0)) return site("POST", { op: "result", id: o.id, ok: false, skip: true, err: "The desk holds none of this for the trader." });
    const raw = ui >= Number(h.amount) / 10 ** h.decimals ? h.amount : BigInt(Math.floor(ui * 10 ** h.decimals));
    const sig = await swap("sell", o.m, raw.toString(), ui);
    const got = await solDelta(sig);
    log("  done", tag, ui.toFixed(2), "tokens →", got, "SOL", sig);
    await site("POST", { op: "result", id: o.id, ok: true, sig, solOut: got !== null ? Math.max(0, got) : 0, qty: Number(raw) / 10 ** h.decimals });
    await closeEmpty(o.m).catch(() => {});
  } catch (e){
    log("  failed", tag, e.message);
    await site("POST", { op: "result", id: o.id, ok: false, err: String(e.message || e).slice(0, 150) }).catch(() => {});
  }
}

/* ----- weekly settlement: 80% of new realized profit to each trader, part of the rest buys $DESK ----- */
const nextMonday = t => { const d = new Date(t); const add = (8 - d.getUTCDay()) % 7 || 7; return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add, 0, 5); };
const STARTED = Date.now();
async function settle(state){
  const due = nextMonday(state.lastSettle || STARTED);
  if (Date.now() < due) return;
  log("weekly settlement");
  let buyback = 0;
  for (const f of state.funded){
    const profit = +(f.realized - f.settled).toFixed(6);
    if (!(profit > 0.0005)) continue;                       // a losing week carries over: nothing is paid until it's made back
    const amount = +(profit * SPLIT / 100).toFixed(6);
    if (!ON("AUTO_PAYOUT")){ log(`  payout due: ${amount} SOL to ${f.w} (AUTO_PAYOUT is off)`); continue; }
    const bal = await solBalance();
    if (bal - amount < MIN_RESERVE){ log("  desk wallet too low for payout to", f.w); continue; }
    try {
      const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: ME, toPubkey: new PublicKey(f.w), lamports: Math.floor(amount * LAMPORTS_PER_SOL) }));
      tx.feePayer = ME; const lb = await conn.getLatestBlockhash(); tx.recentBlockhash = lb.blockhash; tx.sign(KP);
      const sig = await conn.sendRawTransaction(tx.serialize());
      await conn.confirmTransaction({ signature: sig, blockhash: lb.blockhash, lastValidBlockHeight: lb.lastValidBlockHeight }, "confirmed");
      await site("POST", { op: "payout", w: f.w, profit, amount, sig });
      buyback += (profit - amount) * BUYBACK_PCT / 100;
      log(`  paid ${amount} SOL to ${f.w}`, sig);
    } catch (e){ log("  payout failed", f.w, e.message); }
  }
  if (ON("BUYBACK") && state.ca && buyback >= 0.001){
    try {
      const before = await tokenHolding(state.ca);
      const sig = await swap("buy", state.ca, Math.floor(buyback * LAMPORTS_PER_SOL), buyback);
      await sleep(2500); const after = await tokenHolding(state.ca);
      await site("POST", { op: "buyback", sol: buyback, tokens: Number(after.amount - before.amount) / 10 ** after.decimals, sig });
      log("  bought back $DESK with", buyback.toFixed(4), "SOL", sig);
    } catch (e){ log("  buyback failed", e.message); }
  }
  await site("POST", { op: "settled" });
}

/* ----- pump.fun creator fees into the desk wallet ----- */
let lastClaim = 0;
async function claimFees(){
  if (!ON("CLAIM_FEES") || Date.now() - lastClaim < 15 * 60 * 1000) return;
  lastClaim = Date.now();
  try {
    const r = await fetch("https://pumpportal.fun/api/trade-local", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: ME58, action: "collectCreatorFee", priorityFee: 0.000005, pool: "pump" }) });
    if (r.status !== 200) return;
    const sig = await sendSigned(VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer())));
    const got = await solDelta(sig);
    if (got && got > 0.0001){ await site("POST", { op: "fees", sol: got, sig }); log("claimed creator fees", got, "SOL", sig); }
  } catch (e){ /* nothing to claim is the usual case */ }
}

/* ----- main loop ----- */
(async () => {
  log(`DESK worker up. Desk wallet ${ME58}. Site ${SITE}.`);
  log(`Auto payout ${ON("AUTO_PAYOUT") ? "on" : "off"} · buyback ${ON("BUYBACK") ? "on" : "off"} · claim fees ${ON("CLAIM_FEES") ? "on" : "off"} · max order ${MAX_ORDER} SOL · reserve ${MIN_RESERVE} SOL`);
  for (;;){
    try {
      const bal = await solBalance().catch(() => null);
      const state = await site("GET", null, `?op=pull&wallet=${ME58}&sol=${bal ?? ""}`);
      for (const o of state.orders) await runOrder(o, state.ctl);
      await settle(state).catch(e => log("settlement error", e.message));
      await claimFees();
    } catch (e){ log("loop:", e.message); await sleep(5000); }
    await sleep(POLL_MS);
  }
})();
