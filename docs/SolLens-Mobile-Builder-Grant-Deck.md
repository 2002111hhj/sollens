# SolLens Mobile

**A Solana token risk check where the link lands — on the phone, before the trade.**

Native Android app for Seeker. Scan, paste, or share a mint; get a sourced risk verdict card. The engine already ships on the web. This grant funds the mobile build.

Hanjun He, solo builder · [Live demo](https://sollens.onrender.com) · [Source (MIT)](https://github.com/2002111hhj/sollens) · [Demo video](https://youtu.be/1EncUZbcPmU)

---

## The problem

**Token links spread on mobile. Risk checks are still desktop-shaped.**

- **A mint arrives in chat.** Someone drops a contract address in a group chat or a post. The decision — ape or skip — happens in that minute, on that phone.
- **Checking means leaving.** Copy the mint, switch apps, open an explorer built for a wide screen, piece together authorities, liquidity, and holders by hand.
- **So most people skip it.** The checks that catch mint authority, thin pools, and concentrated holders are exactly the ones that take too long on a phone.

---

## What exists today

**The engine is live, not a mockup.**

- **Deterministic rules, no LLM guessing.** Mint/freeze authorities, pool liquidity, holder concentration, wash-trading signals, peer comparison.
- **Every number carries its source.** No-data stays unscored; LOW needs authority, liquidity, and concentration checks — else UNKNOWN.
- Tested risk scores on the live web version: **USDC 0/100 · wSOL 0/100 · BONK 13/100**
- Live demo: https://sollens.onrender.com · Open source (MIT): https://github.com/2002111hhj/sollens · Demo video: https://youtu.be/1EncUZbcPmU

---

## The mobile product

**Built around how a mint arrives.**

1. **Import** — Scan a QR code, paste from clipboard, or share a mint straight from chat or browser into SolLens.
2. **Verdict card** — LOW / MEDIUM / HIGH / UNKNOWN, findings, sources, and check coverage. Partial data reads UNKNOWN, never a green zero.
3. **Watchlist** — Watched tokens re-check on-device (Android 15-minute floor, best-effort); local notification on risk change, last-checked time shown.
4. **Holdings** — Connect a wallet read-only and score every holding, not just the token in front of you.

Quotes are display-only. SolLens never executes a swap and never touches keys.

---

## Solana Mobile Stack

**Native Android, Seeker-first.**

- **Mobile Wallet Adapter** — Read-only wallet connect for the holdings view. The app reads balances and scores them; it cannot move funds.
- **Seed Vault** — On Seeker, the user signs a risk-report attestation (verdict + SHA-256 hash) with Seed Vault. Anyone can verify the signature against the shared report.
- **Fallback, honestly labeled** — Other Android phones sign via MWA signMessage. No Seeker yet: Seed Vault will be built to the SDK and labeled untested until device QA (in the budget).
- **dApp Store** — Native Kotlin / Jetpack Compose, submitted to the Solana dApp Store in milestone 3. Not a web wrapper.

---

## SKR

**SKR does two jobs. No new token.**

- **Access** — Holding or staking SKR unlocks the monitoring tier: portfolio-wide checks, watchlist 5 → 50, best-effort alert cadence at the Android floor. Free tier stays useful: single-token checks for everyone.
- **Payments** — Extended reports (top-20 holder breakdown, pool history, peer set, from the same sourced checks) payable in SKR, per report. Pay for the one token you are about to size into. No subscription required.

SKR is the product's currency, not a marketing line. We issue nothing and sell nothing.

---

## Milestones and budget

**12 weeks, three milestones, $15,000.**

| Milestone | Scope | Proof |
|---|---|---|
| M1 · Weeks 1–4 · $5,000 | Android MVP: scan / paste / share import, verdict card with coverage | Installable APK + scoring fixtures |
| M2 · Weeks 5–8 · $5,000 | MWA holdings risk, Seed Vault attestation, watchlist alerts | Recorded device wallet flow + measured alert delay |
| M3 · Weeks 9–12 · $5,000 | SKR tier, report payments, dApp Store submission | MIT release tag + submission receipt |

Budget: development $9,000 · RPC/API 12 months $2,000 · test device + QA $1,500 · design + demo $1,500 · contingency $1,000.

Milestone-based payout. Funds go to building and running the app — not liquidity, not ads.

---

## The ask

**$15,000 in the $10k–$20k bracket.**

- **Who is building it.** Hanjun He, solo. CS bachelor's, master's student. Shipped the SolLens web version alone — engine, deployment, demo, open source.
- **What you get.** A native Seeker app that makes the risky minute safer, open source under MIT, submitted to the dApp Store.
- **What could go wrong.** No Seeker device yet, so Seed Vault is built to the SDK and labeled untested until device QA. Data gaps read UNKNOWN, not green — coverage grows with paid API tiers.

Try the engine now: https://sollens.onrender.com · https://github.com/2002111hhj/sollens · https://youtu.be/1EncUZbcPmU · X @AZU_hanjun

**Check the token before you ape. On the phone where the link landed.**
