// netlify/functions/target.js  (v2)
//
// Va a Yahoo Finance desde el servidor (sin problemas de CORS) y devuelve, por ticker:
// precio, target price (media/alto/bajo/mediana), consenso de analistas y ratios.
//
// Dos formas de usarla:
//   /.netlify/functions/target?ticker=AAPL              -> un ticker (compatible con la versión anterior)
//   /.netlify/functions/target?tickers=AAPL,MSFT,NVDA   -> hasta 15 tickers en una sola llamada
//
// Mejoras vs v1:
//  - Reutiliza cookie+crumb entre llamadas (antes pedía ambos en CADA ticker = 3 requests por ticker)
//  - Si el crumb vence, lo renueva solo y reintenta
//  - Reintenta con espera cuando Yahoo responde 429/5xx
//  - Modo batch con concurrencia controlada y tope de tiempo (devuelve lo que alcanzó)
//  - Caché de CDN: pedir de nuevo lo mismo dentro de 15 min no vuelve a tocar Yahoo
//  - Devuelve más campos (precio, ratios, desglose de recomendaciones)

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MODULES = 'financialData,defaultKeyStatistics,summaryDetail,price,recommendationTrend';
const MAX_BATCH = 15;
const CONCURRENCY = 5;
const DEADLINE_MS = 8500;          // Netlify corta a los 10 s: devolvemos parcial antes
const SESSION_TTL_MS = 25 * 60 * 1000;
const TICKER_RE = /^[A-Z0-9][A-Z0-9.\-]{0,9}$/;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
};

// Se mantiene mientras la función esté "caliente" en Netlify
let session = null;       // { cookie, crumb, at }
let sessionPromise = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchTimeout(url, opts = {}, ms = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function extractCookie(res) {
  // getSetCookie() existe en Node 18.14+; si no, caemos al header plano
  let list = [];
  if (typeof res.headers.getSetCookie === 'function') list = res.headers.getSetCookie();
  if (!list.length) {
    const raw = res.headers.get('set-cookie');
    if (raw) list = raw.split(/,(?=\s*[A-Za-z0-9_\-]+=)/);
  }
  return list.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
}

async function newSession() {
  const cRes = await fetchTimeout('https://fc.yahoo.com/', { headers: { 'User-Agent': UA }, redirect: 'manual' }, 5000);
  const cookie = extractCookie(cRes);
  if (!cookie) throw new Error('Yahoo no entregó cookie');
  const kRes = await fetchTimeout('https://query2.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'User-Agent': UA, Cookie: cookie },
  }, 5000);
  const crumb = (await kRes.text()).trim();
  if (!kRes.ok || !crumb || crumb.length < 5 || crumb.includes('<') || /too many/i.test(crumb)) {
    throw new Error(`Yahoo no entregó crumb (HTTP ${kRes.status})`);
  }
  return { cookie, crumb, at: Date.now() };
}

async function getSession(force = false) {
  if (!force && session && Date.now() - session.at < SESSION_TTL_MS) return session;
  if (!sessionPromise) {
    sessionPromise = newSession()
      .then((s) => { session = s; return s; })
      .finally(() => { sessionPromise = null; });
  }
  return sessionPromise;
}

// ── Precios históricos / actuales (para P.Compra y P.Actual del portfolio)
// Yahoo cotiza en pesos los CEDEARs, acciones y bonos argentinos con sufijo .BA (AAPL.BA, GGAL.BA, AL30.BA)
async function fetchPx(symbol, fromDate, attempt = 0) {
  const s = await getSession();
  const p1 = Math.floor(new Date(fromDate + 'T00:00:00Z').getTime() / 1000) - 86400;
  const p2 = Math.floor(Date.now() / 1000) + 86400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d&events=div%7Csplit`;
  let res;
  try {
    res = await fetchTimeout(url, { headers: { 'User-Agent': UA, Cookie: s.cookie } }, 6500);
  } catch (e) {
    if (attempt < 1) { await sleep(300); return fetchPx(symbol, fromDate, attempt + 1); }
    throw new Error(e.name === 'AbortError' ? 'timeout' : e.message);
  }
  if ((res.status === 429 || res.status >= 500) && attempt < 2) {
    await sleep(600 * (attempt + 1));
    return fetchPx(symbol, fromDate, attempt + 1);
  }
  if (res.status === 404) throw new Error('Símbolo no encontrado');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(j?.chart?.error?.description || 'Sin datos');
  const ts = r.timestamp || [];
  const close = r.indicators?.quote?.[0]?.close || [];
  const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);
  // Primer cierre en o después de la fecha pedida (si cayó en fin de semana/feriado toma el siguiente día hábil)
  let fromPrice = null, fromDay = null;
  for (let i = 0; i < ts.length; i++) {
    if (close[i] != null && day(ts[i]) >= fromDate) { fromPrice = close[i]; fromDay = day(ts[i]); break; }
  }
  let current = r.meta?.regularMarketPrice ?? null, currentDay = r.meta?.regularMarketTime ? day(r.meta.regularMarketTime) : null;
  if (current == null) {
    for (let i = ts.length - 1; i >= 0; i--) if (close[i] != null) { current = close[i]; currentDay = day(ts[i]); break; }
  }
  if (current == null && fromPrice == null) throw new Error('Sin cotización');
  return { symbol, currency: r.meta?.currency || null, fromPrice, fromDay, current, currentDay };
}

const raw = (v) => (v !== null && typeof v === 'object' ? v.raw : v);
const num = (v) => {
  v = raw(v);
  return typeof v === 'number' && isFinite(v) ? v : null;
};

function normalize(ticker, result) {
  const fd = result.financialData || {};
  const ks = result.defaultKeyStatistics || {};
  const sd = result.summaryDetail || {};
  const pr = result.price || {};
  const rt = result.recommendationTrend?.trend || [];
  const cur = rt.find((t) => t.period === '0m') || rt[0] || null;

  const ev = num(ks.enterpriseValue);
  const ebitda = num(fd.ebitda);
  let evEbitda = num(ks.enterpriseToEbitda);
  if (evEbitda == null && ev && ebitda && ebitda > 0) evEbitda = ev / ebitda;

  const roe = num(fd.returnOnEquity);
  const roa = num(fd.returnOnAssets);
  const de = num(fd.debtToEquity);

  return {
    ticker,
    // Precio
    price: num(fd.currentPrice) ?? num(pr.regularMarketPrice),
    changePercent: num(pr.regularMarketChangePercent) != null ? num(pr.regularMarketChangePercent) * 100 : null,
    prevClose: num(pr.regularMarketPreviousClose) ?? num(sd.previousClose),
    marketCap: num(pr.marketCap) ?? num(sd.marketCap),
    // Target / consenso
    target: num(fd.targetMeanPrice),
    high: num(fd.targetHighPrice),
    low: num(fd.targetLowPrice),
    median: num(fd.targetMedianPrice),
    numAnalysts: num(fd.numberOfAnalystOpinions),
    recommendationKey: fd.recommendationKey ?? null,
    recommendationMean: num(fd.recommendationMean),
    recBreakdown: cur
      ? { sb: cur.strongBuy || 0, b: cur.buy || 0, h: cur.hold || 0, s: cur.sell || 0, ss: cur.strongSell || 0, period: cur.period }
      : null,
    // Ratios, en las mismas unidades que usa el screener:
    // ROE/ROA en %, D/E como razón (Yahoo lo da en %), Current Ratio y múltiplos tal cual
    pe: num(sd.trailingPE) ?? num(ks.trailingPE),
    forwardPe: num(sd.forwardPE) ?? num(ks.forwardPE),
    evEbitda,
    roe: roe != null ? roe * 100 : null,
    roa: roa != null ? roa * 100 : null,
    debtEquity: de != null ? de / 100 : null,
    currentRatio: num(fd.currentRatio),
    source: 'yahoo',
  };
}

// Pide un ticker. Devuelve el objeto normalizado o lanza error.
async function fetchOne(ticker, attempt = 0) {
  let s = await getSession();
  const url = () =>
    `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(ticker)}` +
    `?modules=${MODULES}&formatted=false&crumb=${encodeURIComponent(s.crumb)}`;

  let res;
  try {
    res = await fetchTimeout(url(), { headers: { 'User-Agent': UA, Cookie: s.cookie } }, 6000);
  } catch (e) {
    if (attempt < 1) { await sleep(300); return fetchOne(ticker, attempt + 1); }
    throw new Error(e.name === 'AbortError' ? 'timeout' : e.message);
  }

  // Crumb vencido o cookie inválido -> renovar una vez
  if (res.status === 401 || res.status === 403) {
    if (attempt < 2) {
      s = await getSession(true);
      return fetchOne(ticker, attempt + 1);
    }
    throw new Error(`HTTP ${res.status}`);
  }
  // Límite de Yahoo o error temporal -> esperar y reintentar
  if (res.status === 429 || res.status >= 500) {
    if (attempt < 2) {
      await sleep(600 * (attempt + 1) + Math.random() * 300);
      return fetchOne(ticker, attempt + 1);
    }
    throw new Error(`HTTP ${res.status}`);
  }
  if (res.status === 404) throw new Error('Ticker no encontrado en Yahoo');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const j = await res.json();
  const r = j?.quoteSummary?.result?.[0];
  if (!r) throw new Error(j?.quoteSummary?.error?.description || 'Sin datos');
  return normalize(ticker, r);
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };

  const q = event.queryStringParameters || {};

  // Modo precios: ?px=AAPL.BA@2024-02-28,SPY.BA@2024-01-15  (símbolo@fecha de ingreso)
  if (q.px) {
    const items = [...new Set(q.px.split(',').map((x) => x.trim()).filter(Boolean))].slice(0, MAX_BATCH);
    const out = {}, errs = {};
    const queue = items.slice();
    const started0 = Date.now();
    const work = async () => {
      while (queue.length) {
        if (Date.now() - started0 > DEADLINE_MS) return;
        const it = queue.shift();
        const [sym, date] = it.split('@');
        if (!/^[A-Za-z0-9][A-Za-z0-9.\-^=]{0,14}$/.test(sym || '') || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) { errs[it] = 'Formato inválido'; continue; }
        try { out[it] = await fetchPx(sym.toUpperCase(), date); } catch (e) { errs[it] = e.message; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length || 1) }, work));
    const hdr = { ...CORS, 'Cache-Control': Object.keys(errs).length || queue.length ? 'no-store' : 'public, max-age=120' };
    return { statusCode: 200, headers: hdr, body: JSON.stringify({ results: out, errors: errs, pending: queue }) };
  }

  const single = (q.ticker || '').toUpperCase().trim();
  const list = (q.tickers || single)
    .toUpperCase()
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const tickers = [...new Set(list)];

  if (!tickers.length) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: 'Falta el parámetro. Usá ?ticker=AAPL o ?tickers=AAPL,MSFT' }) };
  }
  if (tickers.length > MAX_BATCH) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `Máximo ${MAX_BATCH} tickers por llamada` }) };
  }
  const bad = tickers.find((t) => !TICKER_RE.test(t));
  if (bad) {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: `Ticker inválido: ${bad}` }) };
  }

  const started = Date.now();
  const results = {};
  const errors = {};
  const queue = [...tickers];

  async function worker() {
    while (queue.length) {
      if (Date.now() - started > DEADLINE_MS) return;
      const t = queue.shift();
      try {
        results[t] = await fetchOne(t);
      } catch (e) {
        errors[t] = e.message;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tickers.length) }, worker));
  const pending = queue.slice(); // los que no llegaron por tiempo

  const okCount = Object.keys(results).length;
  const cacheable = okCount > 0 && !Object.keys(errors).length && !pending.length;
  const headers = { ...CORS };
  if (cacheable) {
    headers['Cache-Control'] = 'public, max-age=300';
    headers['Netlify-CDN-Cache-Control'] = 'public, s-maxage=900, stale-while-revalidate=3600';
  } else {
    headers['Cache-Control'] = 'no-store';
  }

  // Modo un-solo-ticker: misma forma que la v1 para no romper nada
  if (single && !q.tickers) {
    const r = results[single];
    const body = r
      ? r
      : { ticker: single, target: null, source: 'yahoo', error: errors[single] || (pending.length ? 'timeout' : 'Sin datos') };
    return { statusCode: 200, headers, body: JSON.stringify(body) };
  }

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({ results, errors, pending, ms: Date.now() - started }),
  };
};

// Solo para pruebas locales
exports._internals = { normalize, extractCookie };
