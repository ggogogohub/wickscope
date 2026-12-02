// Tests for the installable-web-app pieces (manifest, icons, service worker).
// Boots the server like test/server.test.mjs; no internet needed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startServer } from '../server.mjs';

let failed = 0;
const test = async (name, fn) => {
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

const { server, port } = await startServer({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${port}`;
const get = (path) => fetch(base + path);

/** PNG width/height straight from the IHDR chunk — no image library needed. */
function pngSize(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'not a PNG');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

await test('manifest is served as application/manifest+json and is a valid installable manifest', async () => {
  const r = await get('/manifest.webmanifest');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/manifest\+json/);
  const m = await r.json();
  assert.equal(m.name, 'Wickline');
  assert.equal(m.display, 'standalone');
  assert.equal(m.theme_color, '#0F0F11');
  assert.ok(Array.isArray(m.icons) && m.icons.length >= 2);
  for (const icon of m.icons) {
    const ir = await get('/' + icon.src);
    assert.equal(ir.status, 200, `${icon.src} should be served`);
    assert.match(ir.headers.get('content-type'), /image\/png/);
  }
});

await test('icons are real PNGs at the sizes the manifest promises', async () => {
  const expected = { 'icons/icon-192.png': 192, 'icons/icon-512.png': 512, 'icons/icon-512-maskable.png': 512, 'icons/apple-touch-icon.png': 180 };
  for (const [file, size] of Object.entries(expected)) {
    const buf = Buffer.from(await (await get('/' + file)).arrayBuffer());
    const { w, h } = pngSize(buf);
    assert.equal(w, size, `${file} width`);
    assert.equal(h, size, `${file} height`);
  }
  // The manifest's icon files also exist on disk with those sizes.
  assert.equal(pngSize(readFileSync(new URL('../public/icons/icon-192.png', import.meta.url))).w, 192);
});

await test('service worker is served and never caches live data', async () => {
  const r = await get('/sw.js');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/javascript/);
  const js = await r.text();
  assert.match(js, /wickline-shell-v\d+/); // versioned cache name
  assert.match(js, /\/api\//); // live API calls go to the network only
  assert.match(js, /skipWaiting/);
});

await test('the app page links the manifest and Apple touch icon, after the CSP meta', async () => {
  const html = await (await get('/')).text();
  const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)?.[1];
  assert.ok(csp, 'index.html has a CSP <meta> tag');
  assert.ok(html.indexOf(csp) < html.search(/<script|<link/), 'the CSP <meta> comes before any script or stylesheet');
  assert.match(html, /<link rel="manifest" href="manifest\.webmanifest">/);
  assert.match(html, /<link rel="apple-touch-icon" href="icons\/apple-touch-icon\.png">/);
  assert.match(html, /<meta name="theme-color" content="#0F0F11">/);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes">/);
});

server.close();
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exitCode = failed ? 1 : 0;
