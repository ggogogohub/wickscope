// Offline UTC provenance tests: execute the actual private feed/normalizer functions without
// starting a server or touching an application profile, cache or market network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { aggregateSessions, aggregateUtc, groupBars, sessionStart, tfById } from '../public/js/timeframes.js';
import { offsetAt } from '../lib/tz.mjs';
import { chartBucketUtc } from '../server.mjs';

const serverSource = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const feedSource = readFileSync(new URL('../public/js/datafeed.js', import.meta.url), 'utf8');
const normalization = serverSource.slice(serverSource.indexOf('function normalizeChart('), serverSource.indexOf('async function yahooChart('));
const normalizeChart = new Function('offsetAt', 'chartBucketUtc', 'DAY', 'sessionOpens', 'cleanSpikes', 'aggregateSessions', 'sessionStart', `${normalization}; return normalizeChart;`)(offsetAt, chartBucketUtc, 86400, () => ({ starts: [], open: 9.5 * 3600 }), x => x, aggregateSessions, sessionStart);
const sec = text => Date.parse(text) / 1000;
const quote = (time, extra = {}) => ({ time, open: 100, high: 102, low: 99, close: 101, volume: 10, ...extra });
const withoutUtc = bars => bars.map(({ utcTime, ...bar }) => bar);
const ny = 'America/New_York';
const makeJson = (timestamps) => ({ chart: { result: [{
  meta: { gmtoffset: -18000, exchangeTimezoneName: ny, instrumentType: 'EQUITY' },
  timestamp: timestamps,
  indicators: { quote: [{ open: timestamps.map(() => 100), high: timestamps.map(() => 102), low: timestamps.map(() => 99), close: timestamps.map(() => 101), volume: timestamps.map(() => 10) }] },
}] } });

test('Yahoo preserves source instants for winter and summer while axis stays 09:30', () => {
  const stamps = [sec('2026-07-01T13:30:00Z'), sec('2026-11-02T14:30:00Z')];
  const out = normalizeChart(makeJson(stamps), { spacing: 60, interval: '1m', daily: false });
  assert.equal(out.meta.tzOffset, -18000);
  assert.deepEqual(out.bars.map(b => b.utcTime), stamps);
  assert.deepEqual(out.bars.map(b => b.time % 86400), [34200, 34200]);
  assert.notEqual(out.bars[0].time - out.meta.tzOffset, stamps[0]);
});

test('Yahoo daily axis remains midnight but UTC is the original source instant', () => {
  const stamp = sec('2026-07-01T13:30:00Z');
  const out = normalizeChart(makeJson([stamp]), { spacing: 86400, interval: '1d', daily: true });
  assert.equal(out.bars[0].time, sec('2026-07-01T00:00:00Z'));
  assert.equal(out.bars[0].utcTime, stamp);
});

test('aggregation retains old OHLCV/time and optional UTC denotes bucket start', () => {
  const time = sec('2026-07-01T09:31:00Z');
  const bars = [quote(time, { utcTime: time + 14400 }), quote(time + 60, { utcTime: time + 14460 })];
  const opts = { anchor: t => sessionStart(t, 34200), trimFirst: false };
  const old = aggregateSessions(withoutUtc(bars), 300, opts);
  const result = aggregateSessions(bars, 300, { ...opts, utcAt: chartBucketUtc(ny, -18000) });
  assert.deepEqual(withoutUtc(result), old);
  assert.equal(result[0].time, time - 60);
  assert.equal(result[0].utcTime, sec('2026-07-01T13:30:00Z'));
  assert.ok(!('utcTime' in old[0]), 'legacy bars do not gain a fabricated UTC field');
});

test('Yahoo normalization aggregation preserves UTC across winter/summer sessions', () => {
  const stamps = [sec('2026-07-01T13:30:00Z'), sec('2026-07-01T13:31:00Z'), sec('2026-11-02T14:30:00Z')];
  const out = normalizeChart(makeJson(stamps), { spacing: 60, interval: '1m', daily: false, aggregate: 300 });
  assert.deepEqual(out.bars.map(b => b.utcTime), [stamps[0], stamps[2]]);
  assert.equal(out.bars[0].volume, 20);
});

test('historical Yahoo old caches derive UTC from stored time, not current offset or stale field', async () => {
  const fn = serverSource.slice(serverSource.indexOf('async function yahooOlder('), serverSource.indexOf('/** A crypto chart'));
  const stamps = [sec('2026-07-01T13:30:00Z'), sec('2026-11-02T14:30:00Z')];
  const rows = stamps.map(time => quote(time, { utcTime: 1 }));
  const history = { settings: {}, older: async () => ({ bars: rows, done: true }), window: async () => ({ bars: rows, more: false }) };
  const info = new Map([['TEST', { tz: ny, off: -18000, sessionOpen: 34200 }]]);
  const older = new Function('parseTf', 'yahooPlan', 'yahooInfo', 'offsetAt', 'chartBucketUtc', 'history', 'alpacaKeyFor', 'alpacaSymbol', 'aggregateSessions', 'sessionStart', `${fn}; return yahooOlder;`)(() => ({ sec: 60 }), () => ({ daily: false, interval: '1m', spacing: 60 }), info, offsetAt, chartBucketUtc, history, () => null, () => null, aggregateSessions, sessionStart);
  const out = await older({ symbol: 'TEST', tf: '1m', before: sec('2027-01-01T00:00:00Z'), count: 10 });
  assert.deepEqual(out.bars.map(b => b.utcTime), stamps);
  assert.deepEqual(out.bars.map(b => b.time % 86400), [34200, 34200]);
  const window = await older({ symbol: 'TEST', tf: '1m', from: sec('2026-01-01T00:00:00Z'), count: 10, forward: true });
  assert.deepEqual(window.bars.map(b => b.utcTime), stamps);
});

test('bucket UTC resolver keeps exact provider instants for unchanged chart times', () => {
  const source = { time: 100, utcTime: 1234 };
  assert.equal(chartBucketUtc(ny, -18000)(100, source), source.utcTime);
});

test('bucket UTC resolver uses the historical offset at winter and summer starts', () => {
  const resolve = chartBucketUtc(ny, -18000);
  for (const [date, offset] of [['2026-07-01', -14400], ['2026-11-02', -18000]]) {
    const time = sec(`${date}T09:31:00Z`);
    assert.equal(resolve(time - 60, { time, utcTime: time - offset }), time - 60 - offset);
  }
});

test('Yahoo live trades preserve provider UTC and leave exchange-axis time unchanged', () => {
  let receive;
  const yahooLive = { subscribe: (ticker, callback) => { receive = callback; return () => {}; } };
  // YahooFeed.subscribe also subscribes to the TradingView live feed (tvLive);
  // the stub keeps TV ticks out of this UTC test while satisfying that free variable.
  const tvLive = { subscribe: () => () => {} };
  const src = feedSource.slice(feedSource.indexOf('class YahooFeed'), feedSource.indexOf('export function createFeed'));
  const Yahoo = new Function('yahooLive', 'tvLive', 'setTimeout', 'clearTimeout', 'REGULAR_SESSION', 'PRE_MARKET', 'AFTER_HOURS', `${src}; return YahooFeed;`)(yahooLive, tvLive, () => 1, () => {}, 1, 2, 3);
  const feed = Object.create(Yahoo.prototype);
  Object.assign(feed, { ticker: 'TEST', tf: tfById('5m'), tzOffset: -18000, server: true, dayVolume: null });
  let tick;
  feed.subscribe({ bars: () => {}, status: () => {}, tick: t => { tick = t; } });
  const stamp = sec('2026-11-02T14:30:00Z');
  receive({ t: stamp * 1000, p: 101, v: 10, m: 1 });
  assert.equal(tick.utcTime, stamp);
  assert.equal(tick.time, stamp - 18000);
  feed.close();
});

const binanceClass = feedSource.slice(feedSource.indexOf('class BinanceFeed'), feedSource.indexOf('const COINBASE_REST'));
// Only exercise pure methods: constructor/fetch/subscribe are never called.
const Binance = new Function('aggregateUtc', 'groupBars', `${binanceClass}; return BinanceFeed;`)(aggregateUtc, groupBars);
test('crypto UTC survives chart conversion, aggregation and live grouped bars', () => {
  const start = sec('2026-11-28T00:00:00Z');
  const raw = [quote(start), quote(start + 60)];
  const feed = Object.create(Binance.prototype);
  Object.assign(feed, { shift: 28800, plan: { agg: false }, tf: tfById('5m') });
  assert.deepEqual(feed.toChart(raw).map(b => [b.time, b.utcTime]), raw.map(b => [b.time + 28800, b.time]));
  feed.plan.agg = true;
  assert.equal(feed.toChart(raw)[0].utcTime, start);
  feed.liveStart = start;
  feed.recent = new Map(raw.map(b => [b.time, b]));
  assert.equal(feed.liveBar().utcTime, start);
  assert.equal(feed.liveBar().time, start + 28800);
});
