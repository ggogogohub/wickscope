// TradingView live quotes for US stocks: the free, no-login Cboe One indicative feed.
//
// Proven live 2026-12-02 with a raw probe (tv-probe2): an anonymous token plus
// browser headers (Chrome User-Agent + Origin https://www.tradingview.com) gets
// the handshake accepted, and one quote session then ticks ~1/sec/symbol.
// The server sends the live Cboe One indicative feed under BOTH NASDAQ:XXX and
// BATS:XXX (identical values on every update); it is NOT the primary exchange
// feed, and for liquid stocks it tracks the primary within cents. qsd messages
// carry only the fields that changed (delta updates) and no server timestamp,
// so ticks are stamped on arrival and merged into a full quote per symbol.
//
// Two things that will bite if ignored:
//  - Node's built-in WebSocket sends no User-Agent/Origin and the handshake is
//    refused (non-101). This streamer uses the `ws` package so it can send
//    browser headers. If `ws` is not installed the streamer stays off and
//    Yahoo remains the live source; nothing else breaks.
//  - The quote feed is indicative and the protocol changes often. Every tick
//    carries src: 'tv' so the UI can label it, and a symbol that errors is
//    retried on the next exchange (NASDAQ -> NYSE -> BATS) instead of silently
//    going stale.

export const TV_WS_URL = 'wss://data.tradingview.com/socket.io/websocket?from=chart';
const TV_FIELDS = ['lp', 'volume', 'ch', 'chp', 'bid', 'ask'];
const TV_MAX_SYMBOLS = 50; // starting cap per connection; no published limit exists

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Origin': 'https://www.tradingview.com',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache',
};

/** Candidate TradingView symbols for a plain ticker, in order to try. */
export function tvCandidates(ticker) {
  return [`NASDAQ:${ticker}`, `NYSE:${ticker}`, `BATS:${ticker}`];
}

/** Wraps a message in TradingView's ~m~len~m~JSON framing. */
export function encodeFrame(obj) {
  const j = JSON.stringify(obj);
  return `~m~${Buffer.byteLength(j)}~m~${j}`;
}

/**
 * Pulls complete ~m~ frames out of a buffer. Returns { frames, rest }: frames
 * are the payload strings (heartbeat payloads included), rest is an incomplete
 * trailing frame to prepend to the next chunk.
 */
export function parseFrames(buf) {
  const frames = [];
  let rest = buf;
  for (;;) {
    if (!rest.startsWith('~m~')) return { frames, rest: '' };
    const lenEnd = rest.indexOf('~m~', 3);
    if (lenEnd === -1) return { frames, rest };
    const len = parseInt(rest.slice(3, lenEnd), 10);
    const start = lenEnd + 3;
    if (rest.length < start + len) return { frames, rest };
    frames.push(rest.slice(start, start + len));
    rest = rest.slice(start + len);
  }
}

export function isHeartbeat(payload) {
  return payload.startsWith('~h~');
}

/** Merges a delta qsd `v` object into the previous full quote (null-safe). */
export function mergeQuote(prev, v) {
  return { ...(prev || {}), ...v };
}

const rand = (n) => [...crypto.getRandomValues(new Uint8Array(n))]
  .map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');

export class TvStreamer {
  // opts.wsClass injects a WebSocket implementation (tests); otherwise the `ws`
  // package is imported lazily so the server still boots without it.
  constructor(opts = {}) {
    this.wsClass = opts.wsClass || null;
    this.wsUrl = opts.wsUrl || TV_WS_URL;
    this.ws = null;
    this.buf = '';
    this.refs = new Map();   // plain ticker -> number of subscribed browsers
    this.clients = new Set();
    this.retry = 0;
    this.idleTimer = null;
    this.last = new Map();   // tv symbol -> merged quote fields
    this.tried = new Map();  // plain ticker -> index into tvCandidates()
    this.subscribed = new Set(); // tv symbols the server accepted
    this.wsWarned = false;
  }

  attach(client) {
    this.clients.add(client);
    const fresh = [];
    for (const s of client.symbols) {
      const n = this.refs.get(s) || 0;
      this.refs.set(s, n + 1);
      if (!n) fresh.push(s);
    }
    clearTimeout(this.idleTimer);
    if (!this.ws) this.connect();
    else if (fresh.length && this.ws.readyState === 1) this.subscribeTickers(fresh);
  }

  detach(client) {
    if (!this.clients.delete(client)) return;
    const gone = [];
    for (const s of client.symbols) {
      const n = (this.refs.get(s) || 1) - 1;
      if (n <= 0) { this.refs.delete(s); gone.push(s); } else this.refs.set(s, n);
    }
    if (gone.length && this.ws?.readyState === 1) {
      for (const s of gone) {
        const sym = this.currentSymbol(s);
        if (sym) this.send({ m: 'quote_remove_symbols', p: [this.qs, sym] });
        this.tried.delete(s);
        this.subscribed.delete(sym);
      }
    }
    if (!this.refs.size) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        if (this.refs.size) return;
        const ws = this.ws;
        this.ws = null;
        ws?.close();
      }, 30000);
      this.idleTimer.unref?.();
    }
  }

  /** Opens the stream again; nothing to do if it isn't open. */
  restart() {
    if (!this.ws) return;
    this.retry = 0;
    this.ws.close(); // onclose reconnects while anyone is watching
  }

  currentSymbol(ticker) {
    const cands = tvCandidates(ticker);
    return cands[this.tried.get(ticker) || 0];
  }

  subscribeTickers(tickers) {
    for (const t of tickers) {
      if (this.refs.size > TV_MAX_SYMBOLS) {
        console.warn(`[tv] more than ${TV_MAX_SYMBOLS} symbols on one TradingView connection; extra symbols may be throttled`);
        break;
      }
      const sym = this.currentSymbol(t);
      if (!this.tried.has(t)) this.tried.set(t, 0);
      if (!this.subscribed.has(sym)) {
        this.subscribed.add(sym);
        this.send({ m: 'quote_add_symbols', p: [this.qs, sym] });
      }
    }
  }

  send(obj) {
    if (this.ws?.readyState === 1) this.ws.send(encodeFrame(obj));
  }

  async ensureWsClass() {
    if (this.wsClass) return this.wsClass;
    try {
      const mod = await import('ws');
      this.wsClass = mod.default;
      return this.wsClass;
    } catch {
      if (!this.wsWarned) {
        this.wsWarned = true;
        console.warn('[tv] TradingView live is off: run `npm install ws` to enable it (Yahoo remains the live source)');
      }
      return null;
    }
  }

  async connect() {
    const WSClass = await this.ensureWsClass();
    if (!WSClass) return; // no `ws` package: stay off, Yahoo covers live prices
    if (this.ws) return;
    const ws = new WSClass(this.wsUrl, { headers: BROWSER_HEADERS });
    this.ws = ws;
    this.cs = 'cs_' + rand(12);
    this.qs = 'qs_' + rand(12);
    this.buf = '';
    ws.on('open', () => {
      this.retry = 0;
      this.send({ m: 'set_auth_token', p: ['unauthorized_user_token'] });
      this.send({ m: 'chart_create_session', p: [this.cs, ''] });
      this.send({ m: 'quote_create_session', p: [this.qs] });
      this.send({ m: 'quote_set_fields', p: [this.qs, ...TV_FIELDS] });
      if (this.refs.size) this.subscribeTickers([...this.refs.keys()]);
    });
    ws.on('message', (data) => this.onData(data.toString()));
    ws.on('unexpected-response', (_req, res) => {
      console.warn(`[tv] handshake refused: HTTP ${res.statusCode} (the socket wants browser headers)`);
    });
    ws.on('error', () => {}); // a close event follows
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.subscribed.clear();
      if (!this.refs.size) return;
      const t = setTimeout(() => { if (!this.ws && this.refs.size) this.connect(); }, Math.min(1000 * 2 ** this.retry++, 30000));
      t.unref?.();
    });
  }

  onData(chunk) {
    this.buf += chunk;
    const { frames, rest } = parseFrames(this.buf);
    this.buf = rest;
    for (const payload of frames) {
      if (isHeartbeat(payload)) {
        this.sendRaw(`~m~${payload.length}~m~${payload}`);
        continue;
      }
      let msg;
      try { msg = JSON.parse(payload); } catch { continue; }
      if (msg.m === 'qsd') this.onQuote(msg.p?.[1]);
      else if (msg.m === 'symbol_error') this.onSymbolError(msg.p?.[1]);
      // quote_completed: initial snapshot done; nothing to do.
    }
  }

  sendRaw(s) {
    if (this.ws?.readyState === 1) this.ws.send(s);
  }

  onQuote(d) {
    if (!d?.n || !d?.v) return;
    const merged = mergeQuote(this.last.get(d.n), d.v);
    this.last.set(d.n, merged);
    if (!Number.isFinite(d.v.lp)) return; // bid/ask/volume-only delta: no new price to chart
    const ticker = d.n.includes(':') ? d.n.slice(d.n.indexOf(':') + 1) : d.n;
    const tick = { s: ticker, p: merged.lp, t: Date.now(), v: merged.volume, m: 1, src: 'tv' };
    for (const c of this.clients) if (c.symbols.has(ticker)) c.send(tick);
  }

  onSymbolError(tvSymbol) {
    // The server refused this exchange for the symbol: try the next candidate.
    for (const [ticker, idx] of this.tried) {
      if (tvCandidates(ticker)[idx] === tvSymbol) {
        const next = idx + 1;
        const cands = tvCandidates(ticker);
        if (next < cands.length) {
          this.tried.set(ticker, next);
          this.subscribed.delete(tvSymbol);
          this.subscribed.add(cands[next]);
          this.send({ m: 'quote_add_symbols', p: [this.qs, cands[next]] });
        } else {
          console.warn(`[tv] no exchange served ${ticker}; leaving it to Yahoo`);
          this.tried.delete(ticker);
        }
        return;
      }
    }
    // Error for a symbol we did not ask about (stale session): ignore.
  }
}
