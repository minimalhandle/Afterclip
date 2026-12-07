// Opens Afterclip's pages as the app does, at http://tauri.localhost with videos on http://asset.localhost, both
// answered from disk by the test, with the backend replaced by mock-tauri.js. Each page's own Content Security Policy
// still applies, so a page that needs something its policy blocks fails here as it would in the app.
const fs = require('node:fs');
const path = require('node:path');
const base = require('@playwright/test');
const fixtures = require('./fixtures');

const RENDERER = path.resolve(__dirname, '..', '..', 'renderer');
const MOCK = path.join(__dirname, 'mock-tauri.js');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json', '.wasm': 'application/wasm', '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.gz': 'application/gzip' };

/** Each window's size in the app (app_windows.rs, main.rs, studio.rs, instant_replay.rs). */
const WINDOWS = {
  panel: { file: 'index.html', width: 420, height: 700 },
  editor: { file: 'editor.html', width: 1120, height: 740 },
  share: { file: 'share.html', width: 1120, height: 740 },
  studio: { file: 'studio.html', width: 780, height: 650 },
  replay: { file: 'replay.html', width: 480, height: 306 },
};

/** Deep-merges b into a, replacing arrays. */
function merge(a, b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b === undefined ? a : b;
  const out = { ...a };
  for (const [key, value] of Object.entries(b)) out[key] = value && typeof value === 'object' && !Array.isArray(value) && a?.[key] ? merge(a[key], value) : value;
  return out;
}

const test = base.test.extend({
  /** open('panel', { settings: { … } }) loads that window with the backend's state changed as given. */
  open: async ({ page }, use) => {
    const problems = [];
    page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`));
    page.on('response', (response) => {
      if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${response.url()}`);
    });
    page.on('console', (message) => {
      // Said again, with its address, by the response handler above.
      if (/^Failed to load resource/.test(message.text())) return;
      if (message.type() === 'error') problems.push(`console: ${message.text()}`);
    });
    await page.route('http://tauri.localhost/**', (route) => {
      const name = decodeURIComponent(new URL(route.request().url()).pathname).replace(/^\/+/, '') || 'index.html';
      const file = path.join(RENDERER, name);
      if (!file.startsWith(RENDERER) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.fulfill({ status: 404, body: 'Not found' });
      return route.fulfill({ status: 200, contentType: TYPES[path.extname(file)] ?? 'application/octet-stream', body: fs.readFileSync(file) });
    });
    await page.route('http://asset.localhost/**', (route) => {
      const wanted = decodeURIComponent(new URL(route.request().url()).pathname.slice(1));
      const asset = wanted.endsWith('.png') ? 'shot.png' : 'clip.mp4';
      const body = fs.readFileSync(path.join(fixtures.ASSETS, asset));
      // In byte ranges, as Tauri's asset protocol answers, because a video can only seek when it can ask for them.
      const range = /bytes=(\d*)-(\d*)/.exec(route.request().headers().range ?? '');
      if (!range) return route.fulfill({ status: 200, contentType: TYPES[path.extname(asset)], body, headers: { 'Accept-Ranges': 'bytes' } });
      const from = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
      const to = range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      return route.fulfill({ status: 206, contentType: TYPES[path.extname(asset)], body: body.subarray(from, to + 1),
        headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${from}-${to}/${body.length}` } });
    });
    await page.clock.setFixedTime(fixtures.NOW);
    const open = async (name, changes = {}, { ready = true } = {}) => {
      const win = WINDOWS[name];
      const state = merge(fixtures.state(), changes);
      await page.setViewportSize({ width: win.width, height: win.height });
      const replayFile = name === 'replay' ? 'C:\\Users\\Player\\AppData\\Local\\Temp\\afterclip-replay.mp4' : null;
      // One script, so the mock is in place before the page's first script runs.
      await page.addInitScript({ content: `${fs.readFileSync(MOCK, 'utf8')}
installAfterclipMock(${JSON.stringify({ state })});
${replayFile ? `window.replayFile = ${JSON.stringify(replayFile)};` : ''}` });
      await page.goto(`http://tauri.localhost/${win.file}`);
      if (ready && name !== 'replay') await page.waitForFunction(() => window.__mock.ready, null, { timeout: 10000 });
      return page;
    };
    open.problems = problems;
    await use(open);
    // A page that throws, or logs an error, fails its test even when every check passed.
    const unexpected = problems.filter((p) => !(open.allowedProblems ?? []).some((allowed) => allowed.test(p)));
    base.expect(unexpected, 'errors in the page').toEqual([]);
  },
});

/** Every call the page made to a backend command, oldest first, as its payloads. */
const callsTo = (page, channel) => page.evaluate((c) => window.__mock.callsTo(c), channel);
/** Waits for the page to call a command, and gives that call's payload. */
async function waitForCall(page, channel, count = 1) {
  await page.waitForFunction(([c, n]) => window.__mock.callsTo(c).length >= n, [channel, count], { timeout: 5000 })
    .catch(async () => { throw new Error(`${channel} was never called. Calls: ${(await page.evaluate(() => window.__mock.calls.map((x) => x.channel))).join(', ')}`); });
  return (await callsTo(page, channel))[count - 1];
}
/** Sends a backend event to the page. */
const emit = (page, name, payload) => page.evaluate(([n, p]) => window.__mock.emit(n, p), [name, payload]);
/** Clears the record of calls, so a check only sees what came after. */
const resetCalls = (page) => page.evaluate(() => { window.__mock.calls.length = 0; });

module.exports = { test, expect: base.expect, callsTo, waitForCall, emit, resetCalls, fixtures, WINDOWS, RENDERER };
