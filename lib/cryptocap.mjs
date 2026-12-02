// Crypto market cap and dominance ("CRYPTOCAP:" symbols): TOTAL, TOTAL2, TOTAL3, BTC.D, ETH.D and
// USDT.D as daily values since 28 Apr 2013, rebuilt from CoinMarketCap's data:
//  - total market cap and Bitcoin dominance: CMC's global metrics, one value a day;
//  - Ethereum's and Tether's market caps: those coins' daily history. ETH's own history is used
//    because the global data's ETH dominance is 0 until about 2020.
//  TOTAL2 = TOTAL × (1 − BTC.D), TOTAL3 = TOTAL2 − ETH, ETH.D and USDT.D = cap / TOTAL (%).
// The endpoints are the ones CoinMarketCap's own website uses (free, no key) but not a documented
// API, so they may change: then these symbols fail with a clear message and nothing else is affected.
// The data is kept on disk (<dataDir>/cryptocap.json): the first load asks for the whole history
// (about 25 requests), later ones only for the days since the last. Values are close to
// TradingView's but not identical, since each counts a slightly different set of coins.
// Pure helpers and the store are unit-tested in test/cryptocap.test.mjs with recorded answers.

import { promises as fs } from 'node:fs';
import path from 'node:path';

const API = 'https://api.coinmarketcap.com/data-api/v3';
const UA = 'Wickline (https://github.com/ggogogohub/wickscope)';
const DAY = 86400;

export const CRYPTOCAP_IDS = ['TOTAL', 'TOTAL2', 'TOTAL3', 'BTC.D', 'ETH.D', 'USDT.D'];
export const START = Date.UTC(2013, 3, 28) / 1000; // CMC's first day
const COINS = { eth: { id: 1027, from: Date.UTC(2015, 7, 7) / 1000 }, usdt: { id: 825, from: Date.UTC(2015, 1, 25) / 1000 } };
// The site answers at most ~2000 points a call: global metrics in chunks of 1500 days, coins of 540.
const CHUNK = { global: 1500 * DAY, coin: 540 * DAY };
const REFRESH = 3600 * 1000; // ask for new days at most once an hour
const OVERLAP = 3 * DAY; // the last days are asked again: the current day's value changes until it ends

/** UTC midnight (seconds) of an ISO time. */
export const dayOf = (iso) => Math.floor(Date.parse(iso) / 1000 / DAY) * DAY;

/** An error the app shows as it is: CoinMarketCap unreachable, or its answers changed. */
const fail = (message, status = 502) => Object.assign(new Error(message), { status });

async function getData(fetchFn, url) {
  let r;
  try {
    r = await fetchFn(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(25000) });
  } catch {
    throw fail('CoinMarketCap is not reachable right now');
  }
  if (!r.ok) throw fail(`CoinMarketCap answered HTTP ${r.status}`);
  const body = await r.json().catch(() => null);
  if (!body || String(body.status?.error_code ?? '0') !== '0') throw fail(`CoinMarketCap: ${body?.status?.error_message || 'unexpected answer'}`);
  return body.data;
}

/** Global metrics → [[day, totalMarketCap, btcDominance], …]. Throws if the shape is not the expected one. */
export function parseGlobal(data) {
  if (!Array.isArray(data?.quotes)) throw fail('CoinMarketCap changed its market data: these symbols are unavailable for now');
  const out = [];
  for (const q of data.quotes) {
    const total = Number(q?.quote?.[0]?.totalMarketCap);
    const btcD = Number(q?.btcDominance);
    if (total > 0 && btcD > 0 && btcD < 100 && q.timestamp) out.push([dayOf(q.timestamp), total, btcD]);
  }
  return out;
}

/** A coin's history → [[day, marketCap], …]. */
export function parseCoin(data) {
  if (!Array.isArray(data?.quotes)) throw fail('CoinMarketCap changed its market data: these symbols are unavailable for now');
  const out = [];
  for (const q of data.quotes) {
    const cap = Number(q?.quote?.marketCap);
    if (cap > 0 && q.timeOpen) out.push([dayOf(q.timeOpen), cap]);
  }
  return out;
}

export const globalUrl = (from, to) => `${API}/global-metrics/quotes/historical?format=chart&interval=1d&timeStart=${from}&timeEnd=${to}`;
export const coinUrl = (id, from, to) => `${API}/cryptocurrency/historical?id=${id}&convertId=2781&timeStart=${from}&timeEnd=${to}&interval=1d`;

/**
 * One index from the kept data ({ global: { day: [total, btcD] }, eth: { day: cap }, usdt: { day: cap } }):
 * [[time, value], …], oldest first. Days missing a coin's value are left out of the indices that need it.
 */
export function cryptocapSeries(id, data) {
  const out = [];
  const days = Object.keys(data.global || {}).map(Number).sort((a, b) => a - b);
  for (const t of days) {
    const [total, btcD] = data.global[t];
    const eth = data.eth?.[t], usdt = data.usdt?.[t];
    let v = null;
    switch (id) {
      case 'TOTAL': v = total; break;
      case 'BTC.D': v = btcD; break;
      case 'TOTAL2': v = total * (1 - btcD / 100); break;
      // Before Ethereum existed TOTAL3 is TOTAL2.
      case 'TOTAL3': if (t < COINS.eth.from || eth) v = total * (1 - btcD / 100) - (eth || 0); break;
      case 'ETH.D': if (eth) v = (eth / total) * 100; break;
      case 'USDT.D': if (usdt) v = (usdt / total) * 100; break;
      default: throw fail(`Unknown symbol CRYPTOCAP:${id}`, 404);
    }
    if (Number.isFinite(v) && v > 0) out.push([t, v]);
  }
  return out;
}

/** The newest day kept in a map of days (or null). */
const lastDay = (m) => {
  let last = null;
  for (const k of Object.keys(m || {})) if (last == null || Number(k) > last) last = Number(k);
  return last;
};

/**
 * The kept CoinMarketCap data, in memory and (with a dir) on disk. `fetchFn` and `now` (seconds) can
 * be replaced in tests.
 */
export class CryptocapStore {
  constructor({ dir = null, fetchFn = (...a) => fetch(...a), now = () => Math.floor(Date.now() / 1000) } = {}) {
    this.file = dir ? path.join(dir, 'cryptocap.json') : null;
    this.fetchFn = fetchFn;
    this.now = now;
    this.data = null; // { global, eth, usdt }
    this.checked = 0; // when new days were last asked for (ms)
    this.pending = null;
  }

  async read() {
    if (this.data || !this.file) return;
    try {
      const d = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (d && typeof d.global === 'object') this.data = { global: d.global, eth: d.eth || {}, usdt: d.usdt || {} };
    } catch { /* nothing kept yet, or a damaged file: start again */ }
  }

  async write() {
    if (!this.file) return;
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.data));
      await fs.rename(tmp, this.file);
    } catch { /* not kept: asked for again next time */ }
  }

  /** Asks for the days after `from` (UTC seconds) in chunks and puts them in `into`. */
  async fill(into, from, chunk, url, parse) {
    const end = this.now() + DAY;
    for (let a = from; a < end; a += chunk) {
      const rows = parse(await getData(this.fetchFn, url(a, Math.min(a + chunk, end))));
      for (const [t, ...v] of rows) into[t] = v.length > 1 ? v : v[0];
    }
  }

  async update() {
    await this.read();
    const d = this.data ? structuredClone(this.data) : { global: {}, eth: {}, usdt: {} };
    const since = (m, first) => Math.max(first, (lastDay(m) ?? first + OVERLAP) - OVERLAP);
    await this.fill(d.global, since(d.global, START), CHUNK.global, globalUrl, parseGlobal);
    for (const [k, c] of Object.entries(COINS)) {
      await this.fill(d[k], since(d[k], c.from), CHUNK.coin, (a, b) => coinUrl(c.id, a, b), parseCoin);
    }
    if (!Object.keys(d.global).length) throw fail('CoinMarketCap sent no market data');
    this.data = d;
    this.checked = Date.now();
    await this.write();
  }

  /**
   * The data, brought up to date at most once an hour. If CoinMarketCap fails, the kept data is used
   * while there is some; without any, the error goes to the chart.
   */
  async get() {
    await this.read();
    if (this.data && Date.now() - this.checked < REFRESH) return this.data;
    this.pending ||= this.update().finally(() => { this.pending = null; });
    try {
      await this.pending;
    } catch (e) {
      if (!this.data) throw e;
      this.checked = Date.now(); // try again in an hour, show the kept days meanwhile
    }
    return this.data;
  }

  /** [[time, value], …] of one symbol ("TOTAL", "BTC.D"…). */
  async series(id) {
    if (!CRYPTOCAP_IDS.includes(id)) throw fail(`Unknown symbol CRYPTOCAP:${id}`, 404);
    return cryptocapSeries(id, await this.get());
  }
}
