// SolLens Webacy integration tests — zero dependencies.
// Spawns server.js against a local mock (CoinGecko + Solana RPC + Webacy)
// and checks: high risk, low risk, 403, timeout, and no-key all behave
// honestly (no-data is never scored, never fabricated).
// Run: node test-webacy.js
'use strict';
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

const HIGH_MINT = 'So11111111111111111111111111111111111111112';
const LOW_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const FORBIDDEN_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const TIMEOUT_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

let failures = 0;
function record(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${detail || ''}`}`);
  if (!ok) failures += 1;
}

function startMock() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = u.pathname;
      const send = (code, obj) => {
        if (res.writableEnded) return;
        try { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); } catch { /* client timed out */ }
      };
      if (p.startsWith('/addresses/') || p.startsWith('/tokens/')) {
        const mint = decodeURIComponent(p.split('/')[2] || '');
        const isToken = p.startsWith('/tokens/');
        if (req.headers['x-api-key'] !== 'test-key') return send(401, { message: 'unauthorized' });
        if (mint === FORBIDDEN_MINT) return send(403, { message: 'forbidden' });
        if (mint === TIMEOUT_MINT) {
          const t = setTimeout(() => send(200, isToken ? { data: { risk: { overallRisk: 5 } } }
            : { overallRisk: 5, count: 0, medium: 0, high: 0, issues: [] }), 6000);
          if (t.unref) t.unref();
          return;
        }
        if (mint === HIGH_MINT) {
          return send(200, isToken ? { data: { risk: { overallRisk: 85 } } } : {
            overallRisk: 85, count: 1, medium: 0, high: 1, analyzed_at: '2026-12-15T00:00:00Z',
            issues: [{ tags: [{ key: 'drainer', name: 'Drainer', severity: 'high', description: 'test' }] }],
          });
        }
        return send(200, isToken ? { data: { risk: { overallRisk: 5 } } }
          : { overallRisk: 5, count: 0, medium: 0, high: 0, analyzed_at: '2026-12-15T00:00:00Z', issues: [] });
      }
      if (p.includes('/onchain/') && p.includes('/pools')) return send(200, { data: [] });
      if (p.includes('/onchain/') && p.includes('/tokens/')) {
        return send(200, { data: { attributes: { name: 'Test', symbol: 'TEST', price_usd: '1', fdv_usd: 1000000, market_cap_usd: 1000000, coingecko_coin_id: null } } });
      }
      if (req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          let body = {};
          try { body = JSON.parse(raw); } catch { body = {}; }
          const method = body.method;
          const result = method === 'getAccountInfo' ? { value: null }
            : method === 'getTokenSupply' ? { value: { amount: '1000', decimals: 6, uiAmountString: '0.001' } }
            : method === 'getTokenLargestAccounts' ? { value: [] } : null;
          send(200, { jsonrpc: '2.0', id: body.id ?? 1, result });
        });
        return;
      }
      return send(200, { data: [], ok: true });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function spawnServer(port, extraEnv) {
  const env = { ...process.env, PORT: String(port), ...extraEnv };
  delete env.COINGECKO_DEMO_API_KEY;
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  child.getLogs = () => logs;
  return child;
}
async function waitUp(port) {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) }); if (r.ok) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}
async function analyze(port, mint) {
  const r = await fetch(`http://127.0.0.1:${port}/api/analyze?mint=${encodeURIComponent(mint)}`, { signal: AbortSignal.timeout(20000) });
  return { status: r.status, json: await r.json().catch(() => null) };
}

(async () => {
  const mock = await startMock();
  const base = `http://127.0.0.1:${mock.port}`;
  const common = { WEBACY_API_BASE: base, COINGECKO_API_BASE: base, SOLANA_RPC_URL: `${base}/rpc` };
  const child = spawnServer(3199, { ...common, WEBACY_API_KEY: 'test-key' });
  const childNoKey = spawnServer(3200, { ...common, WEBACY_API_KEY: '' });
  try {
    if (!await waitUp(3199)) throw new Error(`server did not start: ${child.getLogs()}`);
    if (!await waitUp(3200)) throw new Error(`no-key server did not start: ${childNoKey.getLogs()}`);

    const low = await analyze(3199, LOW_MINT);
    record('low risk: webacy ok, overall_risk 5, no tags',
      low.json?.webacy?.status === 'ok' && low.json.webacy.overall_risk === 5 && low.json.webacy.tags.length === 0,
      JSON.stringify(low.json?.webacy));

    const high = await analyze(3199, HIGH_MINT);
    const mentions = (high.json?.findings || []).some((f) => String(f.text).includes('Webacy'));
    record('high risk: webacy ok 85, drainer tag, Webacy finding, score raised vs low',
      high.json?.webacy?.status === 'ok' && high.json.webacy.overall_risk === 85
        && high.json.webacy.tags.some((t) => t.key === 'drainer') && mentions
        && typeof high.json.risk_score === 'number' && high.json.risk_score > low.json.risk_score,
      `score high=${high.json?.risk_score} low=${low.json?.risk_score} webacy=${JSON.stringify(high.json?.webacy)}`);

    const forbidden = await analyze(3199, FORBIDDEN_MINT);
    record('403 on both endpoints: no-data, report still returned',
      forbidden.status === 200 && forbidden.json?.webacy?.status === 'no-data',
      JSON.stringify(forbidden.json?.webacy));

    const started = Date.now();
    const timeout = await analyze(3199, TIMEOUT_MINT);
    const elapsed = Date.now() - started;
    record('timeout: no-data, analyze returns without hanging on Webacy',
      timeout.status === 200 && timeout.json?.webacy?.status === 'no-data' && elapsed < 12000,
      `elapsed=${elapsed}ms webacy=${JSON.stringify(timeout.json?.webacy)}`);

    const noKey = await analyze(3200, LOW_MINT);
    record('no key: no-data with not-configured reason, report still returned',
      noKey.status === 200 && noKey.json?.webacy?.status === 'no-data'
        && String(noKey.json.webacy.reason).includes('not configured'),
      JSON.stringify(noKey.json?.webacy));

    const health = await (await fetch('http://127.0.0.1:3199/api/health')).json();
    record('health reports webacy_key_configured without leaking the key',
      health.webacy_key_configured === true && !JSON.stringify(health).includes('test-key'),
      JSON.stringify(health));
  } catch (e) {
    failures += 1;
    console.log(`FAIL harness — ${e.message}`);
  } finally {
    child.kill('SIGTERM'); childNoKey.kill('SIGTERM'); mock.server.close();
    console.log(failures ? `\n${failures} failure(s)` : '\nAll Webacy tests passed');
    setTimeout(() => process.exit(failures ? 1 : 0), 100);
  }
})();
