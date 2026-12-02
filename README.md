Kategori: Följ smarta pengar · prop desk (trader-verktyg)
Tagline: Prove it on paper. Trade the desk.
Plattform: pump.fun
CA: (vid launch)   Domän: desk.fun (förslag)   X: @TradeTheDesk (förslag)
Stil: egen trading-terminal · svart + lila (#9C8CFF) · Instrument Serif + IBM Plex Sans/Condensed/Mono

# DESK

En memecoin-prop firm med en riktig terminal för pump.fun-coins. Du bevisar din trading på ett paper-konto
mot live-priser. Klarar du evalen blir du funded: desk-plånboken kopierar då varje trade du gör med riktig SOL
och betalar dig 80 % av vinsten varje vecka. Tradern får aldrig nyckeln, desken handlar åt dig.

## Vad som är riktigt / roadmap

Riktigt (live):
- Terminalen: Pulse (Final Stretch ≥ 80 % och Migrated, live från Jupiter), coin-sidor med candles
  (GeckoTerminal) och trade-bubblor, live-trades (PumpPortal), wallet tracker, träningsbana, leaderboard, funded-vägg
- Inloggning med wallet-signatur (bara ett meddelande, aldrig en transaktion)
- Evalen: 10 paper-SOL, pass vid 13 SOL med 10 stängda trades över 2 dagar, blown vid 7 SOL, max 25 % av equity
  per coin, bara Final Stretch + Migrated, 1 % avgift per fill, 8 h cooldown efter blown
- Fills prissätts av servern från bonding curve-kontot (Solana RPC) eller poolen (DexScreener), med price impact
- Funded-böcker: varje fill köas och workern gör samma trade med riktig SOL via Jupiter (PumpPortal som reserv),
  i proportion till allokeringen (0,25 SOL per trader)
- Veckoutbetalning måndag 00:05 UTC: 80 % av ny realiserad vinst till tradern, del av desks 20 % köper $DESK
- Creator fees claimas automatiskt in i desk-plånboken
- Exponeringstak, nödbroms och "stäng allt" på /admin.html
- Delningskort (1200×630) för eval och funded

Roadmap (står som "Next" i docs):
- Skalningsplanen upp till 25 SOL per trader, så länge fees inte räcker

Leaderboard och funded-vägg börjar tomma. Inga påhittade traders.

## Fyll i vid launch

1. `index.html`, CONFIG överst: `ca`, `x`, `site`, `dexscreener`, `deskWallet`
2. Vercel → projektet → Settings → Environment Variables:
   - `TOKEN_CA` = $DESK:s CA
   - `DESK_WALLET` = desk-plånbokens publika adress
   - `HELIUS_API_KEY` = gratis nyckel från helius.dev (annars används en publik RPC)
   - `WORKER_KEY`, `ADMIN_KEY`, `DESK_SECRET` = tre långa slumpnycklar. Öppna `/admin.html` och tryck
     "Make keys" så får du dem.
3. Vercel → Storage → Create → Blob → koppla till projektet (ger `BLOB_READ_WRITE_TOKEN`).
   Utan den visar desken "storage" och evalen kan inte startas.
4. Redeploy (Deployments → ⋯ → Redeploy).

## Desk-plånboken och workern (Railway, bara klick)

Desk-plånboken:
- Skapa en ny plånbok i Phantom som bara används till desken.
- Launcha $DESK från den plånboken, så hamnar creator fees där och workern claimar dem automatiskt.
- Lägg in lite SOL för avgifter. Exportera privata nyckeln (Phantom → Settings → kontot → Show Private Key).
  Den klistras bara in i Railway, aldrig någon annanstans.

Workern:
1. railway.app → New Project → Deploy from GitHub repo → välj `desk`
2. Service → Settings → Root Directory: `worker`
3. Variables, klistra in:
   - `DESK_URL` = sajtens adress, t.ex. https://desk.fun
   - `WORKER_KEY` = samma som på Vercel
   - `DESK_KEY` = desk-plånbokens privata nyckel
   - `HELIUS_API_KEY` = samma som på Vercel
   - `AUTO_PAYOUT` = 1, `BUYBACK` = 1, `CLAIM_FEES` = 1
   - Säkerhet (valfritt): `MAX_ORDER_SOL` (1), `MIN_RESERVE_SOL` (0,05), `MAX_SLIPPAGE_BPS` (1500)
4. Deploy. Loggen ska säga "DESK worker up" och funded-väggen visar Worker: online.

Nödbroms: `/admin.html` → "Pull the brake". Köp pausas direkt, sälj går igenom.
Hårdare stopp: sätt `BRAKE` = 1 på Railway, eller stoppa tjänsten.

## Kolla efter deploy

- Lampan säger LIVE och båda kolumnerna fylls med coins och bilder
- En coin-sida visar candles, bubblor och live-trades
- `/api/desk` svarar med `"storage": true`
- Anslut en plånbok, starta evalen, köp och sälj en coin
- `/admin.html` med ADMIN_KEY visar desken, och Worker: online när Railway kör
- Typsnitten syns och og-bilden visas när länken klistras in i X

## Filer

- `index.html` – terminalen (allt i en fil). `docs.html` – regler, funded, utbetalningar, risker. `admin.html` – ägarens kontroller
- `api/` – Vercel-funktioner: `pulse`, `quote`, `auth`, `start`, `trade`, `me`, `desk`, `worker`, `admin`, `gt` (+ `_lib.js` med reglerna)
- `worker/` – desk-workern (Railway)
- `lib/charts.js` – TradingView Lightweight Charts
- `fonts/` – egna typsnitt
- `grafik/` – pfp, banner, launch, og, fav (`out/`), källan `graphics.html` + `render.py`, och `x-kit.md`
