// SolLens — Solana token pre-trade / portfolio risk agent (minimal runnable version)
// Zero external dependencies: plain Node.js (v18+) using built-in http + fetch.
// All API keys are OPTIONAL and read from env only. Never fabricate data:
// any metric the APIs don't return is reported as `null` / "no data".
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

// Minimal zero-dependency .env loader (README tells judges to copy
// .env.example to .env; without this the file was silently ignored).
try {
  const envText = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  for (const rawLine of envText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
} catch { /* .env is optional; ignore a missing or unreadable file. */ }

const PORT = Number(process.env.PORT || 3000);
// COINGECKO_API_BASE lets tests (or a regional mirror/proxy) point the
// client at another CoinGecko-compatible base URL; default is the public API.
const CG_BASE = process.env.COINGECKO_API_BASE || 'https://api.coingecko.com/api/v3';
const CG_KEY = process.env.COINGECKO_DEMO_API_KEY || ''; // optional demo key
const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
// Webacy (DD.xyz) threat signals — optional. Free Demo plan: 500 CU/month
// (~100 address-risk calls) at 1 rps, so results are cached per mint for
// 24h. Key is read from env only and sent as the x-api-key header; it never
// appears in responses, sources, or logs. WEBACY_API_BASE is a test hook.
const WEBACY_KEY = process.env.WEBACY_API_KEY || '';
const WEBACY_BASE = (process.env.WEBACY_API_BASE || 'https://api.webacy.com').replace(/\/+$/, '');
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

// ---- server-side cache (CoinGecko free tier is rate-limited) ----------------
const CACHE_TTL_MS = 60_000;
const cache = new Map(); // url -> { at, status, body }
async function cgFetch(url) {
  const now = Date.now();
  const hit = cache.get(url);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit;
  const headers = { accept: 'application/json' };
  if (CG_KEY) headers['x-cg-demo-api-key'] = CG_KEY;
  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    return { ok: false, status: 0, error: `network error: ${e.message}`, body: null };
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  const out = { ok: res.ok, status: res.status, error: res.ok ? null : `CoinGecko HTTP ${res.status}`, body };
  if (res.ok) cache.set(url, { at: now, ...out });
  return out;
}

// ---- Solana JSON-RPC --------------------------------------------------------
// Retries once on HTTP 429 (the public endpoint rate-limits specific calls).
async function rpc(method, params, attempt = 0) {
  let res;
  try {
    res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    return { ok: false, error: `RPC network error: ${e.message}`, result: null };
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) return { ok: false, error: `RPC HTTP ${res.status}`, result: null };
  if (body && body.error) {
    if (body.error.code === 429 && attempt === 0) {
      await new Promise((r) => setTimeout(r, 2000));
      return rpc(method, params, 1);
    }
    return { ok: false, error: `RPC error: ${body.error.message || JSON.stringify(body.error)}`, result: null };
  }
  return { ok: true, error: null, result: body ? body.result : null };
}

// ---- stablecoin exemption ---------------------------------------------------
// A regulated stablecoin's active mint/freeze authorities are normal issuer
// control, not a rug signal — so authority flags must not count toward the
// risk score for stablecoins. Detection:
//  (a) known mainstream stablecoin mints (curated list), or
//  (b) heuristic: price pegged ≈ $1 AND large market cap (≥ $100M) AND a
//      USD-pegged name/symbol. The heuristic needs all three, so a small
//      $1-priced meme token never qualifies. The exemption never applies to
//      non-stablecoins.
const STABLECOIN_MINTS = {
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 'USDT',
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXoW': 'PYUSD',
};
function detectStablecoin(mint, token) {
  if (STABLECOIN_MINTS[mint]) return { is: true, reason: `known stablecoin mint (${STABLECOIN_MINTS[mint]})` };
  if (token) {
    const price = Number(token.price_usd || 0);
    const mcap = Number(token.market_cap_usd || 0);
    const label = `${token.symbol || ''} ${token.name || ''}`.toLowerCase();
    if (price >= 0.98 && price <= 1.02 && mcap >= 100_000_000 && /usd|stable/.test(label)) {
      return { is: true, reason: `peg heuristic: price $${price} ≈ $1, market cap $${mcap.toLocaleString()}, USD-pegged name/symbol` };
    }
  }
  return { is: false, reason: null };
}

// ---- risk scoring -----------------------------------------------------------
function score(points, max) { return Math.max(0, Math.min(100, Math.round((points / max) * 100))); }

// ---- Webacy threat signals --------------------------------------------------
// GET /addresses/{mint}?chain=sol (threat risks: overallRisk 0-100 + issues)
// and GET /tokens/{mint}?chain=sol (score at data.risk.overallRisk; may 403
// on the free Demo plan). Contract endpoints are EVM-only, so they are not
// used. Any failure — no key, 401/402/403/404/429/5xx, timeout, network —
// is recorded as no-data and never scored: a missing Webacy answer is not
// evidence the token is safe, and never a fabricated score.
const WEBACY_CACHE_TTL_OK_MS = 24 * 3600 * 1000;
const WEBACY_CACHE_TTL_NODATA_MS = 3600 * 1000;
const webacyCache = new Map(); // mint -> { at, value }

function webacyNum(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}
function webacyTagsFromIssues(issues) {
  const out = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!issue || typeof issue !== 'object') continue;
    for (const t of Array.isArray(issue.tags) ? issue.tags : [issue]) {
      if (!t || typeof t !== 'object') continue;
      const key = String(t.key || t.id || t.name || '').trim();
      const name = String(t.name || t.key || '').trim();
      const severity = String(t.severity || t.level || '').trim().toLowerCase();
      if (key || name) out.push({ key, name, severity });
    }
  }
  return out;
}
function webacyDedupeTags(tags, limit = 12) {
  const seen = new Set();
  const out = [];
  for (const t of Array.isArray(tags) ? tags : []) {
    const id = String((t && (t.key || t.name)) || '').toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ key: t.key || '', name: t.name || t.key || '', severity: t.severity || '' });
    if (out.length >= limit) break;
  }
  return out;
}
async function webacyFetch(pathname) {
  try {
    const res = await fetch(`${WEBACY_BASE}${pathname}`, {
      headers: { 'x-api-key': WEBACY_KEY, accept: 'application/json' },
      signal: AbortSignal.timeout(4000),
    });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { ok: res.ok, status: res.status, body, error: res.ok ? null : `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, status: 0, body: null, error: e && e.name === 'TimeoutError' ? 'timeout' : `network error: ${e.message}` };
  }
}
async function webacyThreatSignals(mint) {
  const cached = webacyCache.get(mint);
  if (cached) {
    const ttl = cached.value.status === 'ok' ? WEBACY_CACHE_TTL_OK_MS : WEBACY_CACHE_TTL_NODATA_MS;
    if (Date.now() - cached.at < ttl) return cached.value;
  }
  const store = (value) => { webacyCache.set(mint, { at: Date.now(), value }); return value; };
  if (!WEBACY_KEY) {
    return store({ status: 'no-data', reason: 'Webacy API key not configured (WEBACY_API_KEY unset) — threat-signal check skipped, not scored.', endpoints: [] });
  }
  const addressPath = `/addresses/${encodeURIComponent(mint)}?chain=sol`;
  const tokenPath = `/tokens/${encodeURIComponent(mint)}?chain=sol`;
  const endpoints = [
    { label: 'Webacy threat risks (GET /addresses/{mint}?chain=sol)', url: `${WEBACY_BASE}${addressPath}` },
    { label: 'Webacy token risk (GET /tokens/{mint}?chain=sol)', url: `${WEBACY_BASE}${tokenPath}` },
  ];
  // Sequential, not parallel: the Demo plan allows 1 request/second.
  const addressRes = await webacyFetch(addressPath);
  const tokenRes = await webacyFetch(tokenPath);
  const addressBody = addressRes.ok && addressRes.body && typeof addressRes.body === 'object' ? addressRes.body : null;
  const tokenBody = tokenRes.ok && tokenRes.body && typeof tokenRes.body === 'object' ? tokenRes.body : null;
  const addressIssues = addressBody
    ? (Array.isArray(addressBody.issues) ? addressBody.issues
      : (addressBody.details && Array.isArray(addressBody.details.issues) ? addressBody.details.issues : []))
    : [];
  const tokenIssues = tokenBody
    ? (Array.isArray(tokenBody.issues) ? tokenBody.issues
      : (tokenBody.data && Array.isArray(tokenBody.data.issues) ? tokenBody.data.issues
        : (tokenBody.details && Array.isArray(tokenBody.details.issues) ? tokenBody.details.issues : [])))
    : [];
  const overallRisk = addressBody ? webacyNum(addressBody.overallRisk) : null;
  const tokenRisk = tokenBody
    ? (webacyNum(tokenBody.data && tokenBody.data.risk && tokenBody.data.risk.overallRisk)
      ?? webacyNum(tokenBody.risk && tokenBody.risk.overallRisk)
      ?? webacyNum(tokenBody.data && tokenBody.data.overallRisk))
    : null;
  if (overallRisk === null && tokenRisk === null) {
    const reason = !addressBody && !tokenBody
      ? `Webacy unavailable (addresses: ${addressRes.error || 'no data'}; tokens: ${tokenRes.error || 'no data'}) — threat-signal check skipped, not scored.`
      : 'Webacy returned no risk score — threat-signal check skipped, not scored.';
    return store({ status: 'no-data', reason, endpoints });
  }
  const tags = webacyDedupeTags([...webacyTagsFromIssues(addressIssues), ...webacyTagsFromIssues(tokenIssues)]);
  return store({
    status: 'ok',
    overall_risk: overallRisk,
    token_risk: tokenRisk,
    issue_count: addressBody ? (webacyNum(addressBody.count) ?? addressIssues.length) : tokenIssues.length,
    medium_count: addressBody ? (webacyNum(addressBody.medium) ?? tags.filter((t) => t.severity.includes('med')).length) : tags.filter((t) => t.severity.includes('med')).length,
    high_count: addressBody ? (webacyNum(addressBody.high) ?? tags.filter((t) => t.severity.includes('high')).length) : tags.filter((t) => t.severity.includes('high')).length,
    tags,
    analyzed_at: (addressBody && (addressBody.analyzed_at || addressBody.analyzedAt)) || (tokenBody && (tokenBody.analyzed_at || tokenBody.analyzedAt)) || null,
    endpoints,
  });
}
// Webacy can only ADD flags/points (max 20 of the risk max); a clean Webacy
// result never subtracts points earned by other checks. No-data adds 0/0.
function webacyRiskPoints(webacy) {
  if (!webacy || webacy.status !== 'ok') return { points: 0, max: 0, flags: [] };
  const risks = [webacy.overall_risk, webacy.token_risk].filter((v) => typeof v === 'number' && Number.isFinite(v));
  const effective = risks.length ? Math.max(...risks) : null;
  const endpoint = (typeof webacy.token_risk === 'number'
    && (typeof webacy.overall_risk !== 'number' || webacy.token_risk > webacy.overall_risk))
    ? 'GET /tokens/{mint}?chain=sol' : 'GET /addresses/{mint}?chain=sol';
  const flags = [];
  let points = 0;
  if (effective !== null) {
    if (effective >= 70) { points = 20; flags.push({ severity: 'high', text: `Webacy threat risk ${Math.round(effective)}/100 (Webacy ${endpoint}) — known-threat signals on this mint.` }); }
    else if (effective >= 40) { points = 10; flags.push({ severity: 'medium', text: `Webacy threat risk ${Math.round(effective)}/100 (Webacy ${endpoint}) — elevated threat signals.` }); }
    else flags.push({ severity: 'low', text: `Webacy checked this mint: threat risk ${Math.round(effective)}/100 (Webacy ${endpoint}), no major threat flags.` });
  }
  const matched = (webacy.tags || []).filter((t) => /sanction|drainer|scam|honeypot|rugpull|malicious/i.test(`${t.key} ${t.name}`));
  if (matched.length) {
    points = 20;
    flags.push({ severity: 'high', text: `Webacy flagged this mint: ${matched.map((t) => t.name || t.key).slice(0, 3).join(', ')} (Webacy GET /addresses/{mint}?chain=sol).` });
  }
  return { points: Math.min(20, points), max: 20, flags };
}

// ---- deterministic agent loop ----------------------------------------------
// Steps are recorded in order with their sources, so the verdict is auditable.
// Branching:
//   low liquidity (< $50k)  -> deepen: pool depth + recent trades (wash/whale flags)
//   new token (no market cap / young pool) -> deepen: mint/freeze authority + top holders
//   established token (has market cap) -> peer comparison via CoinGecko categories
async function analyzeToken(mint) {
  const steps = [];
  const findings = [];
  const sources = [];
  let riskPoints = 0; // higher = riskier; max tracked below
  let riskMax = 0;
  const addSource = (label, url) => sources.push({ label, url });
  const flag = (severity, text) => findings.push({ severity, text });

  const cg = (p) => `${CG_BASE}${p}`;

  // STEP 1 — CoinGecko onchain: token info + pools (liquidity / depth)
  const tokenUrl = cg(`/onchain/networks/solana/tokens/${mint}`);
  const poolsUrl = cg(`/onchain/networks/solana/tokens/${mint}/pools`);
  const [tokenRes, poolsRes] = await Promise.all([cgFetch(tokenUrl), cgFetch(poolsUrl)]);
  addSource('CoinGecko onchain token info', tokenUrl);
  addSource('CoinGecko onchain token pools', poolsUrl);

  let token = tokenRes.ok && tokenRes.body && tokenRes.body.data
    ? tokenRes.body.data.attributes : null;
  let fallbackUsed = null;
  // A lookup only proves "unknown mint" when CoinGecko answers definitively:
  // the onchain endpoint 404s, or the fallback contract endpoint 404s.
  // Timeouts, network errors, 429s and 5xx are NOT proof of anything — they
  // mean the lookup itself failed, so the token must be recorded as no-data
  // and must not be scored (a timeout used to be misread as "no onchain
  // record" and, with riskMax collapsed to ~0, scored HIGH RISK 100).
  let tokenDefinitiveUnknown = tokenRes.status === 404;
  // FALLBACK: CoinGecko's /onchain/* endpoints require an API key (HTTP 401
  // without one). The non-onchain contract + simple price endpoints work
  // without a key, so use them for basic identity/price/market-cap and mark
  // pool-level data as "no data — needs a demo key" instead of failing.
  // The same fallback also runs when the onchain call timed out or hit a
  // network error (status 0): a different endpoint may still answer, and
  // recovering identity that way is strictly better than scoring a timeout.
  if (!token && (tokenRes.status === 401 || tokenRes.status === 0)) {
    const contractUrl = cg(`/coins/solana/contract/${mint}`);
    const priceUrl = cg(`/simple/token_price/solana?contract_addresses=${mint}&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true`);
    const [cRes, pRes] = await Promise.all([cgFetch(contractUrl), cgFetch(priceUrl)]);
    addSource('CoinGecko token by contract (no-key fallback)', contractUrl);
    addSource('CoinGecko simple token price (no-key fallback)', priceUrl);
    if (cRes.status === 404) tokenDefinitiveUnknown = true;
    if (cRes.ok && cRes.body) {
      const md = cRes.body.market_data || {};
      const pr = pRes.ok && pRes.body && pRes.body[mint] ? pRes.body[mint] : {};
      token = {
        name: cRes.body.name, symbol: cRes.body.symbol,
        price_usd: (md.current_price && md.current_price.usd) || pr.usd || 0,
        fdv_usd: (md.fully_diluted_valuation && md.fully_diluted_valuation.usd) || 0,
        market_cap_usd: (md.market_cap && md.market_cap.usd) || pr.usd_market_cap || 0,
        coingecko_coin_id: cRes.body.id || null,
      };
      fallbackUsed = tokenRes.status === 401
        ? 'onchain endpoints need a CoinGecko demo key (HTTP 401); basic token data from the no-key contract + simple-price endpoints instead. Pool liquidity, OHLCV and trades are unavailable without a key.'
        : 'onchain token lookup timed out / hit a network error; basic token data recovered from the contract + simple-price endpoints instead. Pool liquidity, OHLCV and trades are unavailable for this run.';
    }
  }
  const pools = poolsRes.ok && Array.isArray(poolsRes.body && poolsRes.body.data)
    ? poolsRes.body.data.map((p) => ({ ...p.attributes, _dex_rel_id: p.relationships && p.relationships.dex && p.relationships.dex.data ? p.relationships.dex.data.id : null })) : [];

  const topPool = pools
    .slice()
    .sort((a, b) => Number(b.reserve_in_usd || 0) - Number(a.reserve_in_usd || 0))[0] || null;

  const fdv = token ? Number(token.fdv_usd || 0) : 0;
  const marketCap = token ? Number(token.market_cap_usd || 0) : 0;
  const liquidityUsd = topPool ? Number(topPool.reserve_in_usd || 0) : 0;
  const priceUsd = token ? Number(token.price_usd || 0) : 0;
  const poolAddress = topPool ? topPool.address : null;
  const poolCreatedAt = topPool ? topPool.pool_created_at : null;

  const stablecoin = detectStablecoin(mint, token);

  steps.push({
    step: 1, name: 'Token info & pools (CoinGecko onchain)',
    status: tokenRes.ok && poolsRes.ok ? 'ok' : (token ? 'partial' : 'partial'),
    detail: token
      ? `name=${token.name || 'no data'} symbol=${token.symbol || 'no data'} price=$${priceUsd || 'no data'} fdv=$${fdv || 'no data'} mcap=$${marketCap || 'no data'}; top pool liquidity=$${liquidityUsd || 'no data'} (${pools.length} pool(s) found)` + (fallbackUsed ? ` NOTE: ${fallbackUsed}` : '') + (stablecoin.is ? ` Stablecoin detected (${stablecoin.reason}) — mint/freeze authority flags are exempted from the risk score; issuer control is normal for a regulated stablecoin.` : '')
      : `CoinGecko token lookup failed: ${tokenRes.error || 'no data'}; pools lookup: ${poolsRes.error || 'no data'}`,
  });

  // Liquidity risk — only counts toward riskMax when the pools endpoint
  // actually returned a list; a skipped no-data check must not deflate
  // the score.
  if (poolsRes.ok) riskMax += 25;
  if (!token && tokenDefinitiveUnknown) { riskPoints += 15; flag('high', 'CoinGecko has no onchain record for this mint — unverified token.'); }
  else if (!token) {
    // Lookup failed (timeout / network error / rate limit / server error) —
    // no-data, not scored. A failed lookup must never be read as "unknown
    // token" (that misread used to produce HIGH RISK 100 on a timeout).
    flag('low', `CoinGecko token lookup unavailable (${tokenRes.error || 'no data'}) — identity check skipped, not scored. Retry later; do not treat this as a verdict on the token.`);
  }
  else if (fallbackUsed && liquidityUsd === 0 && poolsRes.status === 401) {
    // Pool data is unavailable without a demo key — do NOT score it as
    // "zero liquidity"; record it as a data gap instead.
    flag('low', 'Pool liquidity unavailable without a CoinGecko demo key (onchain endpoints return 401) — liquidity check skipped, not scored.');
  }
  else if (!poolsRes.ok) {
    // The token endpoint can succeed without a key while the pools endpoint
    // 401s (verified for wSOL 2026-12-08) — a failed pools fetch is a data
    // gap, not zero liquidity. Only score liquidity when the pools endpoint
    // actually returned a list.
    flag('low', `Pool liquidity unavailable (CoinGecko pools endpoint: ${poolsRes.error || 'no data'}) — liquidity check skipped, not scored.`);
  }
  else if (liquidityUsd > 0 && liquidityUsd < 50_000) { riskPoints += 20; flag('high', `Very low liquidity ($${liquidityUsd.toLocaleString()}) — high slippage / exit risk.`); }
  else if (liquidityUsd > 0 && liquidityUsd < 500_000) { riskPoints += 10; flag('medium', `Thin liquidity ($${liquidityUsd.toLocaleString()}).`); }
  else if (liquidityUsd === 0) { riskPoints += 15; flag('high', 'No pool liquidity reported by CoinGecko — cannot price reliably.'); }

  // Unknown pool age (no pool data, e.g. no CoinGecko key) must NOT be
  // treated as "new" — new means a known young pool.
  const isNew = poolCreatedAt
    ? (Date.now() - new Date(poolCreatedAt).getTime()) < 30 * 24 * 3600 * 1000
    : false;
  const isEstablished = marketCap > 0 && marketCap >= 10_000_000;

  // STEP 2 — OHLCV + recent trades (only when a pool exists). Always fetched
  // when possible; the *branch* is whether we flag wash/whale activity harder.
  let ohlcv = null, trades = null;
  if (poolAddress) {
    const ohlcvUrl = cg(`/onchain/networks/solana/pools/${poolAddress}/ohlcv/day?aggregate=1&limit=14`);
    const tradesUrl = cg(`/onchain/networks/solana/pools/${poolAddress}/trades?limit=20`);
    const [o, t] = await Promise.all([cgFetch(ohlcvUrl), cgFetch(tradesUrl)]);
    addSource('CoinGecko onchain pool OHLCV (14d)', ohlcvUrl);
    addSource('CoinGecko onchain pool trades', tradesUrl);
    ohlcv = o.ok && o.body && o.body.data ? o.body.data.attributes.ohlcv_list : null;
    trades = t.ok && t.body && t.body.data ? t.body.data : null;
    steps.push({
      step: 2, name: 'OHLCV & recent trades (CoinGecko onchain)',
      status: o.ok && t.ok ? 'ok' : 'partial',
      detail: ohlcv
        ? `${topPool && topPool.name ? topPool.name + ' pool — ' : ''}${ohlcv.length} daily candles; latest close $${ohlcv[0][4]}; ${trades ? trades.length : 0} recent trades sampled`
        : `OHLCV: ${o.error || 'no data'}; trades: ${t.error || 'no data'}`,
    });

    // Wash-trading / whale heuristics on the sampled trades.
    // riskMax only counts when trades actually returned data.
    if (trades && trades.length > 0) {
      riskMax += 20;
      const vols = trades.map((tr) => Number(tr.attributes.volume_in_usd || 0));
      const total = vols.reduce((a, b) => a + b, 0);
      const maxTrade = Math.max(...vols);
      const buys = trades.filter((tr) => tr.attributes.kind === 'buy').length;
      const sells = trades.length - buys;
      if (total > 0 && maxTrade / total > 0.5 && trades.length >= 5) {
        riskPoints += 12; flag('medium', `One trade is >50% of sampled volume ($${maxTrade.toLocaleString()} of $${total.toLocaleString()}) — possible whale activity.`);
      }
      if (trades.length >= 10 && (buys === 0 || sells === 0)) {
        riskPoints += 8; flag('medium', `All ${trades.length} sampled trades are one-sided (${buys} buys / ${sells} sells) — possible wash trading.`);
      }
      if (ohlcv && ohlcv.length >= 2) {
        // CoinGecko ohlcv_list is newest-first (official docs example):
        // latest candle is ohlcv[0], previous is ohlcv[1].
        const last = ohlcv[0], prev = ohlcv[1];
        const chg = (last[4] - prev[4]) / prev[4];
        if (Math.abs(chg) > 0.5) { riskPoints += 10; flag('medium', `24h price move ${Math.round(chg * 100)}% — extreme volatility.`); }
      }
    } else {
      steps.push({ step: 2, name: 'Trade-pattern flags', status: 'no-data', detail: 'No recent trades returned — wash/whale checks unavailable.' });
    }

    // BRANCH A: low liquidity -> compare the top 3 pools from the data
    // already fetched (no extra API call): how concentrated is liquidity?
    if (liquidityUsd > 0 && liquidityUsd < 50_000) {
      const top3 = pools.slice().sort((a, b) => Number(b.reserve_in_usd || 0) - Number(a.reserve_in_usd || 0)).slice(0, 3);
      const top3Total = top3.reduce((s, p) => s + Number(p.reserve_in_usd || 0), 0);
      const topShare = top3Total > 0 ? (Number(top3[0].reserve_in_usd || 0) / top3Total) * 100 : 0;
      steps.push({ step: 2, name: 'Branch: low liquidity → depth check', status: topShare > 80 ? 'warn' : 'ok',
        detail: `Top 3 pools by liquidity: ${top3.map((p) => `${p.name || p.address} $${Number(p.reserve_in_usd || 0).toLocaleString()} (${top3Total > 0 ? ((Number(p.reserve_in_usd || 0) / top3Total) * 100).toFixed(1) : '0'}%)`).join('; ')} — top pool holds ${topShare.toFixed(1)}% of combined top-3 liquidity${topShare > 80 ? ' (single-pool dependence — exit depends on one pool)' : ''}. A $${Math.max(1000, liquidityUsd * 0.05).toLocaleString()} sell would move price materially. Trade with small size only.` });
    }
  } else {
    steps.push({ step: 2, name: 'OHLCV & recent trades', status: 'no-data', detail: 'No pool found — OHLCV/trades unavailable.' });
  }

  // STEP 3 — Solana on-chain checks via RPC: mint/freeze authority, supply,
  // top-20 holder concentration.
  const [acctRes, supplyRes, holdersRes] = await Promise.all([
    // NOTE: the public endpoint rejects getParsedAccountInfo ("Method not
    // found"), but getAccountInfo with jsonParsed encoding returns the same
    // parsed mint data, so use that.
    rpc('getAccountInfo', [mint, { encoding: 'jsonParsed' }]),
    rpc('getTokenSupply', [mint]),
    rpc('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]),
  ]);
  addSource('Solana RPC getAccountInfo jsonParsed (mint authority)', RPC_URL);
  addSource('Solana RPC getTokenSupply', RPC_URL);
  addSource('Solana RPC getTokenLargestAccounts', RPC_URL);

  const mintInfo = acctRes.ok && acctRes.result && acctRes.result.value
    && acctRes.result.value.data && acctRes.result.value.data.parsed
    ? acctRes.result.value.data.parsed.info : null;
  const supply = supplyRes.ok && supplyRes.result ? supplyRes.result.value : null;
  const largest = holdersRes.ok && holdersRes.result ? holdersRes.result.value : null;

  let top20Pct = null;
  if (supply && largest && Number(supply.amount) > 0) {
    const top20 = largest.slice(0, 20).reduce((a, h) => a + Number(h.amount || 0), 0);
    top20Pct = (top20 / Number(supply.amount)) * 100;
  }
  steps.push({
    step: 3, name: 'On-chain authorities & holders (Solana RPC)',
    status: acctRes.ok ? 'ok' : 'error',
    detail: mintInfo
      ? `mint_authority=${mintInfo.mintAuthority || 'none (renounced)'} freeze_authority=${mintInfo.freezeAuthority || 'none'} decimals=${mintInfo.decimals} supply=${supply ? supply.uiAmountString : 'no data'}; top-20 holders=${top20Pct === null ? 'no data' : top20Pct.toFixed(1) + '%'}`
      : `RPC mint lookup failed: ${acctRes.error || 'no data'}`,
  });

  // Authorities — stablecoin exemption: for a stablecoin the mint/freeze
  // authorities contribute 0 risk points and 0 to the risk max (they are
  // normal issuer control). The facts are still reported above and in the
  // findings, with an explanation. Non-stablecoins are scored as before.
  if (stablecoin.is) {
    if (mintInfo && (mintInfo.mintAuthority || mintInfo.freezeAuthority)) {
      const which = [mintInfo.mintAuthority ? 'mint' : null, mintInfo.freezeAuthority ? 'freeze' : null].filter(Boolean).join(' + ');
      flag('low', `Mint/freeze authorities are active (${which}), but this is a regulated stablecoin — issuer-controlled mint/freeze is normal, not a rug signal. (stablecoin exemption: 0 risk points)`);
    } else if (!mintInfo) {
      flag('low', 'Could not verify mint authorities via Solana RPC; stablecoin exemption applied from mint identity, so no authority points were scored.');
    }
  } else {
    // Young tokens get a 1.5x multiplier on authority/holder points (and on
    // the corresponding riskMax), so a new token with live authorities scores
    // materially worse than an established one with the same flags.
    const youngMult = isNew ? 1.5 : 1;
    if (mintInfo) {
      riskMax += Math.round(30 * youngMult);
      if (mintInfo.mintAuthority) { riskPoints += Math.round(15 * youngMult); flag('high', `Mint authority is still active (${mintInfo.mintAuthority}) — supply can be inflated.${isNew ? ' (young-token 1.5x multiplier applied)' : ''}`); }
      if (mintInfo.freezeAuthority) { riskPoints += Math.round(10 * youngMult); flag('medium', `Freeze authority is still active (${mintInfo.freezeAuthority}) — accounts can be frozen.${isNew ? ' (young-token 1.5x multiplier applied)' : ''}`); }
    } else if (acctRes.ok) {
      // The RPC call itself succeeded but returned no mint data (account
      // missing or not a mint) — genuinely unverified, so score it.
      riskMax += Math.round(30 * youngMult);
      riskPoints += 15; flag('high', 'Could not verify mint authorities via Solana RPC — treat as unverified.');
    } else {
      // The RPC lookup itself failed (network error / timeout / HTTP error) —
      // no-data, not scored. Same class of bug as the CoinGecko timeout:
      // a failed lookup must never be scored as an unverified token.
      flag('low', `Mint authority lookup unavailable (Solana RPC: ${acctRes.error || 'no data'}) — authority check skipped, not scored.`);
    }
  }

  // Holder concentration is scored for every token, stablecoins included.
  if (mintInfo) {
    if (isNew) {
      steps.push({ step: 3, name: 'Branch: new token → authority & holder check', status: 'ok',
        detail: 'Token/pool is under 30 days old — authority and holder points carry a 1.5x young-token multiplier in the verdict.' });
    }
    if (top20Pct !== null) {
      const youngMult = isNew ? 1.5 : 1;
      riskMax += Math.round(15 * youngMult);
      if (top20Pct > 80) { riskPoints += Math.round(15 * youngMult); flag('high', `Top-20 holders control ${top20Pct.toFixed(1)}% of supply — extreme concentration.${isNew ? ' (young-token 1.5x multiplier applied)' : ''}`); }
      else if (top20Pct > 50) { riskPoints += Math.round(8 * youngMult); flag('medium', `Top-20 holders control ${top20Pct.toFixed(1)}% of supply.${isNew ? ' (young-token 1.5x multiplier applied)' : ''}`); }
    } else {
      flag('low', 'Top-holder concentration unavailable (RPC returned no data).');
    }
  }

  // STEP 4 — Peer comparison (established tokens only): the token's OWN
  // CoinGecko category, not the global top-5 categories.
  let peers = null;
  if (isEstablished) {
    const coinId = token && token.coingecko_coin_id;
    if (coinId) {
      const coinUrl = cg(`/coins/${coinId}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`);
      const coinRes = await cgFetch(coinUrl);
      addSource('CoinGecko coin detail (category)', coinUrl);
      const category = coinRes.ok && coinRes.body && Array.isArray(coinRes.body.categories) && coinRes.body.categories.length > 0
        ? coinRes.body.categories[0] : null;
      if (category) {
        // /coins/markets wants the category *id* (e.g. "stablecoins"), while
        // /coins/{id} returns display names (e.g. "Stablecoins") — map
        // name -> id via the categories list first.
        const catListUrl = cg('/coins/categories?order=market_cap_desc');
        const catListRes = await cgFetch(catListUrl);
        addSource('CoinGecko coin categories (name to id)', catListUrl);
        const catEntry = catListRes.ok && Array.isArray(catListRes.body)
          ? catListRes.body.find((c) => String(c.name || '').toLowerCase() === String(category).toLowerCase()) : null;
        const categoryId = catEntry ? catEntry.id : null;
        if (!categoryId) {
          steps.push({ step: 4, name: 'Peer comparison', status: 'skipped',
            detail: `Category "${category}" has no markets id — peer comparison unavailable.` });
        } else {
        const mkUrl = cg(`/coins/markets?vs_currency=usd&category=${encodeURIComponent(categoryId)}&order=market_cap_desc&per_page=5&page=1`);
        const mkRes = await cgFetch(mkUrl);
        addSource(`CoinGecko markets in category ${category} (peers)`, mkUrl);
        peers = mkRes.ok && Array.isArray(mkRes.body)
          ? mkRes.body.filter((p) => p.id !== coinId).slice(0, 5).map((p) => ({ name: p.name, market_cap: p.market_cap })) : null;
        steps.push({
          step: 4, name: 'Peer comparison (same CoinGecko category)',
          status: mkRes.ok ? 'ok' : 'partial',
          detail: peers && peers.length > 0
            ? `Established token (mcap $${marketCap.toLocaleString()}); category: ${category}; largest peers: ${peers.map((p) => `${p.name} ($${Number(p.market_cap || 0).toLocaleString()})`).join(', ')}`
            : `Category ${category} found but peer market data unavailable: ${mkRes.error || 'no data'}`,
        });
        if (peers && peers.length > 0) {
          riskMax += 5;
          flag('low', 'Established token — peer comparison available; no extra concentration penalty applied.');
        }
        }
      } else {
        steps.push({ step: 4, name: 'Peer comparison', status: 'skipped',
          detail: 'No CoinGecko category for this token — peer comparison unavailable.' });
      }
    } else {
      steps.push({ step: 4, name: 'Peer comparison', status: 'skipped',
        detail: 'No CoinGecko coin id for this token — peer comparison unavailable.' });
    }
  } else {
    steps.push({ step: 4, name: 'Peer comparison', status: 'skipped',
      detail: 'Skipped — token is not established (market cap below $10M or unavailable); peer comparison would not be meaningful.' });
  }

  // STEP 5 — Webacy threat signals (known scam/drainer/sanctioned-address
  // data CoinGecko + RPC cannot provide). Optional key; no-data is never
  // scored, and a clean result never subtracts other checks' points.
  const webacy = await webacyThreatSignals(mint);
  for (const ep of webacy.endpoints || []) addSource(ep.label, ep.url);
  const webacyPoints = webacyRiskPoints(webacy);
  riskPoints += webacyPoints.points;
  riskMax += webacyPoints.max;
  for (const f of webacyPoints.flags) flag(f.severity, f.text);
  steps.push({
    step: 5, name: 'Threat signals (Webacy)',
    status: webacy.status === 'ok' ? 'ok' : 'no-data',
    detail: webacy.status === 'ok'
      ? `overall_risk=${webacy.overall_risk ?? 'no data'} token_risk=${webacy.token_risk ?? 'no data'} issues=${webacy.issue_count} (high=${webacy.high_count}, medium=${webacy.medium_count}); tags: ${(webacy.tags || []).map((t) => t.name || t.key).join(', ') || 'none'}; +${webacyPoints.points}/${webacyPoints.max} risk points (Webacy can only add flags).`
      : webacy.reason,
  });

  // If no check returned any data at all (no CoinGecko identity, no pools,
  // no RPC mint data, no Webacy score), there is nothing to score — report
  // UNKNOWN instead of a LOW 0/100 that would look like a clean bill of health.
  const hasAnyData = Boolean(token) || pools.length > 0 || Boolean(mintInfo) || webacy.status === 'ok';
  let riskScore, verdict;
  if (!hasAnyData) {
    riskScore = null;
    verdict = 'UNKNOWN';
    flag('medium', 'No data returned from CoinGecko or Solana RPC (lookups timed out or failed) — this report cannot judge the token. Retry later.');
  } else {
    riskScore = score(riskPoints, riskMax || 1);
    verdict = riskScore >= 60 ? 'HIGH RISK'
      : riskScore >= 35 ? 'MEDIUM RISK'
      : riskScore >= 15 ? 'LOW–MEDIUM RISK' : 'LOW RISK';
  }
  if (findings.length === 0) flag('low', 'No red flags found in the checks that returned data.');

  return {
    mint,
    generated_at: new Date().toISOString(),
    token: token ? { name: token.name, symbol: token.symbol, price_usd: priceUsd, fdv_usd: fdv, market_cap_usd: marketCap, coingecko_id: token.coingecko_coin_id || null } : null,
    decimals: mintInfo ? mintInfo.decimals : null,
    liquidity_usd: liquidityUsd || null,
    top_pool: topPool ? { address: poolAddress, name: topPool.name, dex: topPool.dex_id || topPool._dex_rel_id || null, reserve_in_usd: liquidityUsd, created_at: poolCreatedAt } : null,
    top20_holder_pct: top20Pct,
    mint_authority: mintInfo ? (mintInfo.mintAuthority || null) : null,
    freeze_authority: mintInfo ? (mintInfo.freezeAuthority || null) : null,
    authorities_verified: mintInfo ? true : false,
    is_stablecoin: stablecoin.is,
    stablecoin_note: stablecoin.reason,
    is_new: isNew,
    is_established: isEstablished,
    risk_score: riskScore,
    verdict,
    findings,
    webacy,
    steps,
    sources,
    attribution: 'Data by CoinGecko API · Threat signals by Webacy',
    notes: [
      'Fields the APIs did not return are shown as null / "no data" — never estimated.',
      'CoinGecko /onchain/* endpoints require a demo API key (401 without one); without a key, basic token data comes from the no-key contract + simple-price endpoints and pool/OHLCV/trade checks are skipped as no-data.',
      'Timeouts, network errors and rate limits are recorded as no-data and never scored: a failed CoinGecko lookup is not "unknown token", and a failed RPC lookup is not "unverified authorities". If no check returns any data, the verdict is UNKNOWN with no score.',
      'Stablecoin exemption: for regulated stablecoins, active mint/freeze authorities are normal issuer control and are not scored; the authority facts are still reported.',
      'Webacy threat signals (step 5) come from GET /addresses/{mint}?chain=sol and GET /tokens/{mint}?chain=sol. They can only add flags/points (max 20 of the risk max); a clean Webacy result never subtracts other checks\' points, and any Webacy failure (no key, 403, 429, timeout) is no-data and not scored. Free Demo plan is 500 CU/month, so results are cached per mint for 24h.',
      'This is a risk research tool, not investment advice. Memo attestation / Jupiter quote display only; no transaction is executed by the analysis itself.',
    ],
  };
}

// ---- wallet holdings (optional, no wallet required for analysis) ------------
async function walletHoldings(address) {
  const res = await rpc('getTokenAccountsByOwner', [
    address,
    { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
    { encoding: 'jsonParsed' },
  ]);
  if (!res.ok) return { ok: false, error: res.error, holdings: null };
  const accounts = (res.result && res.result.value) || [];
  const holdings = accounts.map((a) => {
    const info = a.account.data.parsed.info;
    return { mint: info.mint, amount: info.tokenAmount.uiAmount, decimals: info.tokenAmount.decimals };
  }).filter((h) => h.amount > 0);
  return { ok: true, error: null, holdings };
}

// ---- Jupiter quote (display only — never executes a swap) ------------------
// Jupiter's free Lite API (lite-api.jup.ag) needs no key; api.jup.ag is the
// fallback. quote-api.jup.ag (v6) is unreachable from this host (fetch fails),
// so it is not used. Verified 2026-12-08: 1 wSOL quoted ≈ $59.66 USDC.
const JUP_QUOTE_URLS = [
  'https://lite-api.jup.ag/swap/v1/quote',
  'https://api.jup.ag/swap/v1/quote',
];
const decimalsCache = new Map(); // mint -> decimals
async function tokenDecimals(m) {
  if (decimalsCache.has(m)) return decimalsCache.get(m);
  const r = await rpc('getAccountInfo', [m, { encoding: 'jsonParsed' }]);
  // data.parsed is undefined for accounts that are not token mints (e.g. the
  // System Program) — guard it instead of throwing.
  const info = r.ok && r.result && r.result.value && r.result.value.data && r.result.value.data.parsed
    ? r.result.value.data.parsed.info : null;
  const d = info ? info.decimals : null;
  if (d !== null && d !== undefined) decimalsCache.set(m, d);
  return (d === null || d === undefined) ? null : d;
}
async function jupiterQuote(inputMint, outputMint, amountAtomic) {
  const q = `inputMint=${encodeURIComponent(inputMint)}&outputMint=${encodeURIComponent(outputMint)}&amount=${encodeURIComponent(String(amountAtomic))}&slippageBps=50`;
  let lastError = 'no Jupiter endpoint reachable';
  for (const base of JUP_QUOTE_URLS) {
    try {
      const res = await fetch(`${base}?${q}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
      const body = await res.json().catch(() => null);
      if (!res.ok) { lastError = `Jupiter HTTP ${res.status}${body && body.error ? ': ' + body.error : ''}`; continue; }
      const [inDec, outDec] = await Promise.all([tokenDecimals(inputMint), tokenDecimals(outputMint)]);
      const inUi = inDec !== null ? Number(body.inAmount) / 10 ** inDec : null;
      const outUi = outDec !== null ? Number(body.outAmount) / 10 ** outDec : null;
      return {
        ok: true, error: null,
        input_mint: body.inputMint, output_mint: body.outputMint,
        in_amount_atomic: body.inAmount, out_amount_atomic: body.outAmount,
        in_amount_ui: inUi, out_amount_ui: outUi,
        input_decimals: inDec, output_decimals: outDec,
        price_impact_pct: body.priceImpactPct === undefined ? null : Number(body.priceImpactPct),
        effective_price: (inUi && outUi) ? outUi / inUi : null, // output units per 1 input unit
        route_count: Array.isArray(body.routePlan) ? body.routePlan.length : null,
        source: base,
      };
    } catch (e) { lastError = `network error: ${e.message}`; }
  }
  return { ok: false, error: lastError };
}

// ---- Memo attestation (optional, Phantom-signed by the user) ---------------
// The server only *drafts* the memo text (report summary + sha256 of the
// report) and fetches a fresh blockhash. It never holds a private key, never
// signs, and never submits on the user's behalf — the browser builds the
// transaction, Phantom signs it, and the signed bytes are relayed to the RPC
// only after the user approves in Phantom.
const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxHySpQMhVXL7uD5f9';
function buildMemo(report) {
  const hash = crypto.createHash('sha256').update(JSON.stringify(report)).digest('hex');
  const sym = (report.token && report.token.symbol) || 'UNKNOWN';
  const shortMint = report.mint.length > 12 ? `${report.mint.slice(0, 4)}…${report.mint.slice(-4)}` : report.mint;
  const scoreText = report.risk_score === null || report.risk_score === undefined ? 'no score' : `${report.risk_score}/100`;
  const memo = `SolLens ${sym} ${report.verdict} ${scoreText} | ${shortMint} | sha256:${hash.slice(0, 16)}`;
  return { memo, memo_bytes: Buffer.byteLength(memo, 'utf8'), report_hash: hash };
}
async function latestBlockhash() {
  const r = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  return r.ok && r.result ? r.result.value.blockhash : null;
}
function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1_000_000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}

// ---- HTTP server ------------------------------------------------------------
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj, null, 2));
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  if (u.pathname === '/api/analyze' && req.method === 'GET') {
    const mint = (u.searchParams.get('mint') || '').trim();
    if (!mint || mint.length < 32) return json(res, 400, { error: 'Provide a valid Solana mint address (?mint=...).' });
    try {
      const report = await analyzeToken(mint);
      return json(res, 200, report);
    } catch (e) {
      return json(res, 500, { error: `Analysis failed: ${e.message}` });
    }
  }
  if (u.pathname === '/api/wallet' && req.method === 'GET') {
    const address = (u.searchParams.get('address') || '').trim();
    if (!address || address.length < 32) return json(res, 400, { error: 'Provide a valid Solana wallet address (?address=...).' });
    try { return json(res, 200, await walletHoldings(address)); }
    catch (e) { return json(res, 500, { error: `Wallet lookup failed: ${e.message}` }); }
  }
  if (u.pathname === '/api/quote' && req.method === 'GET') {
    // ?mint=<input mint>&amount=<UI units, default 1>&outputMint=<default USDC>
    const inputMint = (u.searchParams.get('mint') || u.searchParams.get('inputMint') || '').trim();
    const outputMint = (u.searchParams.get('outputMint') || USDC_MINT).trim();
    const amountUi = Number(u.searchParams.get('amount') || '1');
    if (!inputMint || inputMint.length < 32) return json(res, 400, { ok: false, error: 'Provide a valid input mint (?mint=...).' });
    if (!outputMint || outputMint.length < 32) return json(res, 400, { ok: false, error: 'Provide a valid output mint (?outputMint=...).' });
    if (!Number.isFinite(amountUi) || amountUi <= 0) return json(res, 400, { ok: false, error: 'Provide a positive amount in UI units (?amount=...).' });
    try {
      const inDec = await tokenDecimals(inputMint);
      if (inDec === null) return json(res, 200, { ok: false, error: 'Could not resolve input token decimals via Solana RPC — quote unavailable (no data).' });
      const amountAtomic = Math.round(amountUi * 10 ** inDec);
      const q = await jupiterQuote(inputMint, outputMint, amountAtomic);
      return json(res, 200, { ...q, amount_ui: amountUi, attribution: 'Quote by Jupiter (display only — no swap is executed)' });
    } catch (e) {
      return json(res, 200, { ok: false, error: `Quote failed: ${e.message}` });
    }
  }
  if (u.pathname === '/api/memo') {
    // GET ?mint=... runs a fresh analysis and drafts the memo; POST
    // {report: <analyze report>} drafts from an existing report.
    let report = null;
    if (req.method === 'GET') {
      const mint = (u.searchParams.get('mint') || '').trim();
      if (!mint || mint.length < 32) return json(res, 400, { error: 'Provide a valid Solana mint address (?mint=...) or POST {report}.' });
      try { report = await analyzeToken(mint); }
      catch (e) { return json(res, 500, { error: `Analysis failed: ${e.message}` }); }
    } else if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || !body.report || !body.report.mint) return json(res, 400, { error: 'POST a JSON body {report: <analyze report>}.' });
      report = body.report;
    } else {
      return json(res, 405, { error: 'Method not allowed.' });
    }
    const { memo, memo_bytes, report_hash } = buildMemo(report);
    const blockhash = await latestBlockhash();
    return json(res, 200, {
      ok: true, memo, memo_bytes, report_hash, blockhash,
      mint: report.mint,
      symbol: (report.token && report.token.symbol) || null,
      verdict: report.verdict, risk_score: report.risk_score,
      memo_program_id: MEMO_PROGRAM_ID,
      attribution: 'Data by CoinGecko API',
    });
  }
  if (u.pathname === '/api/relay-tx' && req.method === 'POST') {
    // Relays an already user-signed transaction to the Solana RPC. The server
    // never signs anything; it only forwards the signed bytes. NOTE: the
    // default public RPC rejects sendRawTransaction ("Method not found"), so
    // the frontend prefers Phantom's signAndSendTransaction and only uses
    // this relay as a fallback (it works with a full RPC, e.g. Helius).
    const body = await readJsonBody(req);
    const tx = body && body.tx;
    if (!tx || typeof tx !== 'string') return json(res, 400, { ok: false, error: 'POST a JSON body {tx: "<base64 signed transaction>"}.' });
    const r = await rpc('sendRawTransaction', [tx, { encoding: 'base64', preflightCommitment: 'confirmed' }]);
    if (!r.ok) return json(res, 502, { ok: false, error: r.error });
    return json(res, 200, { ok: true, signature: r.result, explorer_url: `https://solscan.io/tx/${r.result}` });
  }
  if (u.pathname === '/api/health') return json(res, 200, { ok: true, coingecko_key_configured: Boolean(CG_KEY), webacy_key_configured: Boolean(WEBACY_KEY), rpc_url: RPC_URL.replace(/api-key=[^&]*/i, 'api-key=***'), cache_entries: cache.size });

  // static frontend
  let file = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\//, '');
  const fp = path.join(PUBLIC, file);
  if (!fp.startsWith(PUBLIC) || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});

server.listen(PORT, () => {
  console.log(`SolLens running at http://localhost:${PORT}`);
  console.log(`Webacy API key: ${WEBACY_KEY ? 'configured' : 'NOT set (threat signals show no-data)'}`);
  console.log(`CoinGecko demo key: ${CG_KEY ? 'configured' : 'NOT set (public endpoints, cached)'}`);
  console.log(`Solana RPC: ${RPC_URL}`);
});
