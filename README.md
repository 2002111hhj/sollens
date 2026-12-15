# SolLens — Solana Token Pre-Trade / Portfolio Risk Agent

Long Tail hackathon entry (AI Agents with CoinGecko Data track, CoinGecko × Superteam).
Minimal runnable version: a deterministic multi-step agent loop (no LLM required)
that investigates a Solana token and returns a sourced risk verdict.

## Screenshots

![SolLens homepage](docs/images/home.png)
*Homepage — paste a token mint and analyze; no wallet needed.*

![USDC analysis report](docs/images/usdc-report.png)
*USDC report — LOW RISK 0/100. Active mint/freeze authorities are a regulated
stablecoin's normal issuer control, not a rug signal.*

![BONK analysis report](docs/images/bonk-report.png)
*BONK report — LOW RISK 13/100. Thin top-pool liquidity is flagged and scored.*

![Analysis flow](docs/images/demo.gif)
*Analysis flow in 15 seconds — homepage to USDC verdict.*

## What it does

Given a token mint address (and optionally a wallet address), the agent investigates in order:

1. **CoinGecko onchain** — token info + pools (price, FDV, market cap, liquidity/depth)
2. **OHLCV + recent trades** (CoinGecko onchain) — wash-trading / whale flags
3. **Solana on-chain checks via RPC** — mint authority, freeze authority, token supply, top-20 holder concentration
4. **Peer comparison** (established tokens only) — CoinGecko categories
5. **Threat signals (Webacy)** — known scam / drainer / sanctioned-address data (optional key)

Branching: low liquidity (< $50k) → extra pool-depth check; new token (pool < 30 days)
→ authority & holder checks carry extra weight; established token (mcap ≥ $10M) → peer comparison.
Every metric links to the CoinGecko endpoint it came from, and every data view carries
"Data by CoinGecko API".

Wallet connection is **optional**: analysis works without a wallet. A wallet address only
loads SPL holdings (read-only) so you can pick a holding to analyze. No transaction is
ever executed by the analysis itself. Two optional on-chain actions exist, both user-initiated:

- **Memo attestation** — after a report is generated, an optional button signs a short memo
  (report verdict + SHA-256 hash) with Phantom and sends it as a Solana Memo transaction.
  The server only drafts the memo text and fetches a blockhash; it never holds a private key,
  never signs, and never sends anything automatically. The user approves in Phantom and pays
  a small SOL fee (~0.000005 SOL). The button is only enabled when Phantom is detected
  (`window.solana`). Without Phantom, analysis still works fully. The frontend uses Phantom's
  `signAndSendTransaction` (sign + send via Phantom's connection); a server relay endpoint
  (`POST /api/relay-tx`) exists as a fallback, but the default public Solana RPC rejects
  `sendRawTransaction`, so the relay only works with a full RPC endpoint (Helius/QuickNode).
- **Jupiter quote** — the report shows a Jupiter swap quote (token → USDC) for an amount you
  choose. **Display only — no swap is executed.** If Jupiter is unreachable, the quote area
  shows "no data" instead of a fabricated number.

## Stablecoin exemption

A regulated stablecoin's active mint/freeze authorities are normal issuer control, not a rug
signal — so for stablecoins those authorities contribute **0 risk points** (and 0 to the risk
max). Detection: (a) known mainstream stablecoin mints (USDC, USDT, PYUSD), or (b) a
peg heuristic — price ≈ $1 (0.98–1.02) **and** market cap ≥ $100M **and** a USD-pegged
name/symbol. The exemption never applies to non-stablecoins. The authority facts are still
reported in the report, with an explanation ("issuer-controlled mint/freeze is normal for a
regulated stablecoin, not a rug signal"). USDC previously scored MEDIUM 42/100 on authorities
alone; with the exemption it scores LOW 0/100.

## Run it (one command)

```bash
node server.js
# open http://localhost:3000
```

Requires Node.js 18+ (uses built-in `fetch`). **Zero npm dependencies** — nothing to install.

## Configuration (all optional, via environment — never hardcode keys)

```bash
cp .env.example .env   # then edit, or export the vars directly
COINGECKO_DEMO_API_KEY=your_demo_key   # optional; without it, public endpoints + server cache
COINGECKO_API_BASE=https://api.coingecko.com/api/v3   # default; override only for a mirror/proxy (used by tests)
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com   # default public endpoint; set a Helius/QuickNode URL if it 403s
PORT=3000
WEBACY_API_KEY=            # optional; free Demo key from developers.webacy.com
```

## Webacy threat signals

With `WEBACY_API_KEY` set (free Demo key from developers.webacy.com), step 5
calls Webacy `GET /addresses/{mint}?chain=sol` and `GET /tokens/{mint}?chain=sol`
and shows a **Threat signals (Webacy)** section: 0–100 risk bar, issue counts,
and tag chips, each labelled with its endpoint. This is the signal class
CoinGecko + RPC cannot provide — whether the mint is a known drainer, scam, or
sanctioned address. (Webacy contract endpoints are EVM-only and are not used.)

Scoring weight: Webacy contributes at most **20 points** to the risk max.
Effective risk (max of address/token score) ≥ 70, or any
sanctioned/drainer/scam/honeypot/rugpull/malicious tag, adds 20 points and a
high finding; 40–69 adds 10 points; below 40 adds 0. Webacy can only add
flags — a clean Webacy result never subtracts points from other checks.

Free-tier limits: the Demo plan is 500 CU/month (~100 address-risk calls) at
1 request/second, so calls are sequential and results are cached per mint for
24h (no-data cached 1h). Any failure — no key, 401/402/403/404/429, timeout —
is reported as **no-data and never scored**; no score is ever fabricated.
Without a key the section shows "no data — Webacy API key not configured" and
the rest of the report is unaffected. Tests: `node test-webacy.js` (mock
Webacy/CoinGecko/RPC; high risk, low risk, 403, timeout, no key).

Without a CoinGecko demo key the server uses the public endpoints with a 60-second
server-side cache and reports rate-limit / failure states instead of fabricating data.
Any field the APIs don't return is shown as **"no data"**.

## API

- `GET /api/analyze?mint=<mint>` — full agent report (JSON): verdict, risk score, findings, investigation steps, sources
- `GET /api/wallet?address=<wallet>` — SPL holdings (read-only)
- `GET /api/quote?mint=<input mint>&amount=<UI units, default 1>&outputMint=<default USDC>` — Jupiter swap quote, display only (never executes)
- `GET /api/memo?mint=<mint>` or `POST /api/memo` with `{report}` — drafts the memo text (report summary + SHA-256) and a fresh blockhash for Phantom signing
- `POST /api/relay-tx` with `{tx: "<base64 signed transaction>"}` — relays an already user-signed transaction to the Solana RPC (server never signs)
- `GET /api/health` — server status, whether a CoinGecko key is configured

## How each data point is sourced

| Data point | Source |
|---|---|
| Token name/symbol/price/FDV/market cap | CoinGecko `/onchain/networks/solana/tokens/{mint}` |
| Pools & liquidity | CoinGecko `/onchain/networks/solana/tokens/{mint}/pools` |
| OHLCV (14 daily candles) | CoinGecko `/onchain/networks/solana/pools/{pool}/ohlcv/day` |
| Recent trades | CoinGecko `/onchain/networks/solana/pools/{pool}/trades` |
| Peer categories | CoinGecko `/coins/categories` |
| Mint/freeze authority, supply | Solana RPC `getAccountInfo` (jsonParsed), `getTokenSupply` |
| Top-20 holder concentration | Solana RPC `getTokenLargestAccounts` |
| Wallet SPL holdings | Solana RPC `getTokenAccountsByOwner` |
| Jupiter swap quote (display only) | Jupiter Lite API `lite-api.jup.ag/swap/v1/quote` (free, no key; `api.jup.ag` fallback) |
| Threat signals (overall risk, issue tags) | Webacy `GET /addresses/{mint}?chain=sol`, `GET /tokens/{mint}?chain=sol` (optional key; no-data without one) |
| Memo attestation text + blockhash | Server-drafted from the report (SHA-256) + Solana RPC `getLatestBlockhash`; signed in the browser by Phantom |

## Known limitations (minimal version)

- CoinGecko free tier is rate-limited; without a demo key, heavy use may hit 429 (the server caches for 60s and surfaces the error honestly).
- **Failed lookups are no-data, never scored.** A CoinGecko timeout, network error, 429 or 5xx is recorded as "lookup unavailable — check skipped, not scored", never as "unknown token"; a failed Solana RPC lookup is likewise never scored as "unverified authorities". Only a definitive 404 counts as "no onchain record". If no check returns any data at all, the report verdict is `UNKNOWN` with no score instead of a misleading LOW 0/100. When the onchain lookup times out, the server retries identity through the no-key contract + simple-price endpoints before giving up.
- **CoinGecko `/onchain/*` endpoints require a demo API key** (they return HTTP 401 without one — verified 2026-12-08). Without a key, SolLens falls back to the no-key `/coins/solana/contract/{mint}` + `/simple/token_price/solana` endpoints for identity/price/market-cap, and pool liquidity, OHLCV and trade checks are honestly reported as no-data. With `COINGECKO_DEMO_API_KEY` set, the full onchain path runs.
- The public Solana RPC (`api.mainnet-beta.solana.com`) may 403 from some networks — set `SOLANA_RPC_URL` to a free Helius/QuickNode endpoint if so.
- Top-holder data (`top_holders` endpoint) is a paid Analyst-tier CoinGecko endpoint and is intentionally not used; concentration is computed from on-chain RPC instead.
- Jupiter's v6 quote host (`quote-api.jup.ag`) is unreachable from this host (fetch fails); the server uses the free Lite API (`lite-api.jup.ag/swap/v1/quote`) with `api.jup.ag` as fallback — both verified working 2026-12-08.
- Memo attestation requires Phantom in the browser; it cannot be tested end-to-end without a wallet (the `/api/memo` draft + `/api/relay-tx` relay endpoints are tested, the Phantom signing step is not).
- The frontend loads `@solana/web3.js` from unpkg CDN for the memo flow; if the CDN is unreachable, the memo button reports that and analysis still works.

## Submission context

- Hackathon deadline: 2026-12-15 23:59 UTC. Results: 2026-12-22.
- This repo is a local runnable prototype; nothing here submits, deploys, or moves funds.
