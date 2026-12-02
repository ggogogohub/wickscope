// Tests for lib/tv-streamer.mjs. No internet: the upstream socket is faked.
import assert from 'node:assert/strict';
import { TvStreamer, encodeFrame, parseFrames, isHeartbeat, mergeQuote, tvCandidates } from '../lib/tv-streamer.mjs';

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};
const nextTick = () => new Promise((r) => setTimeout(r, 0));

/** Minimal stand-in for the `ws` package: records what it was given and lets the test drive it. */
class FakeWS {
  constructor(url, opts) {
    this.url = url;
    this.opts = opts;
    this.handlers = {};
    this.sent = [];
    this.readyState = 0;
    FakeWS.instances.push(this);
  }

  on(ev, fn) { (this.handlers[ev] ||= []).push(fn); return this; }
  emit(ev, ...args) { for (const fn of this.handlers[ev] || []) fn(...args); }
  open() { this.readyState = 1; this.emit('open'); }
  receive(str) { this.emit('message', Buffer.from(str)); }
  send(s) { this.sent.push(s); }
  close() { this.readyState = 3; this.emit('close'); }
}
FakeWS.instances = [];

const sentObjs = (ws) => ws.sent.map((s) => {
  const { frames } = parseFrames(s);
  return frames.map((f) => JSON.parse(f));
}).flat();

await test('encodeFrame wraps JSON in ~m~len~m~ with the byte length', () => {
  const f = encodeFrame({ m: 'set_auth_token', p: ['unauthorized_user_token'] });
  assert.equal(f, '~m~54~m~{"m":"set_auth_token","p":["unauthorized_user_token"]}');
});

await test('parseFrames pulls one frame, several concatenated frames, and a split frame', () => {
  const a = encodeFrame({ m: 'a' });
  const b = encodeFrame({ m: 'b' });
  assert.deepEqual(parseFrames(a).frames, ['{"m":"a"}']);
  assert.deepEqual(parseFrames(a + b).frames, ['{"m":"a"}', '{"m":"b"}']);
  const cut = a.slice(0, a.length - 3);
  const first = parseFrames(cut);
  assert.deepEqual(first.frames, []);
  assert.equal(first.rest, cut);
  const second = parseFrames(first.rest + a.slice(a.length - 3));
  assert.deepEqual(second.frames, ['{"m":"a"}']);
  assert.equal(second.rest, '');
});

await test('heartbeat payloads are recognised', () => {
  assert.equal(isHeartbeat('~h~42'), true);
  assert.equal(isHeartbeat('{"m":"qsd"}'), false);
});

await test('mergeQuote keeps previous fields across delta updates', () => {
  const m = mergeQuote(mergeQuote(null, { lp: 351.82, volume: 100 }), { bid: 351.81, ask: 351.83 });
  assert.equal(m.lp, 351.82);
  assert.equal(m.volume, 100);
  assert.equal(m.bid, 351.81);
});

await test('tvCandidates tries NASDAQ, then NYSE, then BATS', () => {
  assert.deepEqual(tvCandidates('AAPL'), ['NASDAQ:AAPL', 'NYSE:AAPL', 'BATS:AAPL']);
});

await test('streamer: handshake headers, auth + sessions + fields + subscribe on open', async () => {
  FakeWS.instances = [];
  const st = new TvStreamer({ wsClass: FakeWS });
  st.attach({ symbols: new Set(['AAPL']), send: () => {} });
  await nextTick();
  assert.equal(FakeWS.instances.length, 1);
  const ws = FakeWS.instances[0];
  assert.match(ws.url, /^wss:\/\/data\.tradingview\.com\/socket\.io\/websocket/);
  assert.equal(ws.opts.headers.Origin, 'https://www.tradingview.com');
  assert.match(ws.opts.headers['User-Agent'], /Chrome/);
  ws.open();
  const objs = sentObjs(ws);
  assert.equal(objs[0].m, 'set_auth_token');
  assert.deepEqual(objs[0].p, ['unauthorized_user_token']);
  assert.equal(objs[1].m, 'chart_create_session');
  assert.equal(objs[2].m, 'quote_create_session');
  assert.equal(objs[3].m, 'quote_set_fields');
  assert.deepEqual(objs[3].p.slice(1), ['lp', 'volume', 'ch', 'chp', 'bid', 'ask']);
  assert.equal(objs[4].m, 'quote_add_symbols');
  assert.equal(objs[4].p[1], 'NASDAQ:AAPL');
});

await test('streamer: qsd deltas merge into complete ticks; bid/ask-only deltas emit nothing', async () => {
  FakeWS.instances = [];
  const got = [];
  const client = { symbols: new Set(['AAPL']), send: (t) => got.push(t) };
  const st = new TvStreamer({ wsClass: FakeWS });
  st.attach(client);
  await nextTick();
  const ws = FakeWS.instances[0];
  ws.open();
  const q = (v) => encodeFrame({ m: 'qsd', p: ['qs_x', { n: 'NASDAQ:AAPL', s: 'ok', v }] });
  ws.receive(q({ lp: 351.82, ch: 0.63, chp: 0.18, volume: 13855221 }));
  assert.equal(got.length, 1);
  assert.equal(got[0].s, 'AAPL');
  assert.equal(got[0].p, 351.82);
  assert.equal(got[0].v, 13855221);
  assert.equal(got[0].m, 1);
  assert.equal(got[0].src, 'tv');
  assert.ok(Number.isFinite(got[0].t));
  ws.receive(q({ bid: 351.81, ask: 351.83 }));
  assert.equal(got.length, 1); // no price in the delta: nothing to chart
  ws.receive(q({ lp: 351.8 }));
  assert.equal(got.length, 2);
  assert.equal(got[1].p, 351.8);
  assert.equal(got[1].v, 13855221); // volume carried over from the merged quote
  clearTimeout(st.idleTimer);
});

await test('streamer: heartbeat is echoed verbatim', async () => {
  FakeWS.instances = [];
  const st = new TvStreamer({ wsClass: FakeWS });
  st.attach({ symbols: new Set(['AAPL']), send: () => {} });
  await nextTick();
  const ws = FakeWS.instances[0];
  ws.open();
  ws.sent.length = 0;
  ws.receive('~m~5~m~~h~42');
  assert.deepEqual(ws.sent, ['~m~5~m~~h~42']);
  clearTimeout(st.idleTimer);
});

await test('streamer: symbol_error retries the next exchange', async () => {
  FakeWS.instances = [];
  const st = new TvStreamer({ wsClass: FakeWS });
  st.attach({ symbols: new Set(['AAPL']), send: () => {} });
  await nextTick();
  const ws = FakeWS.instances[0];
  ws.open();
  ws.sent.length = 0;
  ws.receive(encodeFrame({ m: 'symbol_error', p: ['cs_x', 'sds_sym_1', 'invalid symbol', ''] }));
  // That error names a chart symbol, not our quote symbol: ignored.
  assert.equal(ws.sent.length, 0);
  ws.receive(encodeFrame({ m: 'symbol_error', p: ['qs_x', 'NASDAQ:AAPL', 'invalid symbol', ''] }));
  const objs = sentObjs(ws);
  assert.equal(objs.length, 1);
  assert.equal(objs[0].m, 'quote_add_symbols');
  assert.equal(objs[0].p[1], 'NYSE:AAPL');
  clearTimeout(st.idleTimer);
});

await test('streamer: detach unsubscribes and drops the refcount', async () => {
  FakeWS.instances = [];
  const client = { symbols: new Set(['AAPL']), send: () => {} };
  const st = new TvStreamer({ wsClass: FakeWS });
  st.attach(client);
  await nextTick();
  const ws = FakeWS.instances[0];
  ws.open();
  ws.sent.length = 0;
  st.detach(client);
  const objs = sentObjs(ws);
  assert.equal(objs.length, 1);
  assert.equal(objs[0].m, 'quote_remove_symbols');
  assert.equal(objs[0].p[1], 'NASDAQ:AAPL');
  assert.equal(st.refs.size, 0);
  clearTimeout(st.idleTimer);
});

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
