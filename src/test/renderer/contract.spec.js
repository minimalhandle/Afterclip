// Checks the renderer and the Rust backend still agree, without running either: every command a page sends is one
// the backend registers, every event a page waits for is one the backend sends, every element a script looks up by
// id is in its page, and the test backend's settings have exactly the backend's fields.
const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const fixtures = require('./fixtures');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const RENDERER = path.join(ROOT, 'src', 'renderer');
const RUST = path.join(ROOT, 'src-tauri', 'src');
const read = (file) => fs.readFileSync(file, 'utf8');
const rust = fs.readdirSync(RUST).filter((f) => f.endsWith('.rs')).map((f) => read(path.join(RUST, f))).join('\n');
const SCRIPTS = ['app.js', 'editor.js', 'share.js', 'share-tools.js', 'share-extras.js', 'studio.js', 'screenshot-search.js', 'bridge.js', 'replay.js'];
const scripts = Object.fromEntries(SCRIPTS.map((f) => [f, read(path.join(RENDERER, f))]));
const PAGES = { 'index.html': ['app.js', 'screenshot-search.js'], 'editor.html': ['editor.js'], 'share.html': ['share.js', 'share-tools.js', 'share-extras.js'], 'studio.html': ['studio.js'] };

/** Every command a renderer script sends, as written there. */
function invokedChannels() {
  const found = new Set();
  for (const source of Object.values(scripts)) {
    // share-extras.js sends some through runEdit(command, …).
    for (const [, channel] of source.matchAll(/\b(?:invoke|runEdit)\(\s*'([a-z0-9-]+)'/g)) found.add(channel);
  }
  return [...found].sort();
}

test('every command the renderer sends is registered by the backend', () => {
  const block = /generate_handler!\[([\s\S]*?)\]\)/.exec(rust)[1];
  const registered = new Set(block.split(',').map((name) => name.trim().split('::').pop()).filter(Boolean));
  registered.add('window_ready'); // Sent by bridge.js as core.invoke('window_ready').
  const missing = invokedChannels().filter((channel) => !registered.has(channel.replace(/-/g, '_')));
  expect(missing, 'commands the backend doesn\'t register').toEqual([]);
});

test('the test backend answers every command the renderer sends', () => {
  const mock = read(path.join(__dirname, 'mock-tauri.js'));
  const missing = invokedChannels().filter((channel) => !new RegExp(`(^|[\\s{,])'?${channel}'?: `, 'm').test(mock));
  expect(missing, 'commands mock-tauri.js has no answer for').toEqual([]);
});

test('every event the renderer listens for is sent by the backend', () => {
  const listened = new Set();
  for (const source of Object.values(scripts)) for (const [, name] of source.matchAll(/api\.on\('([a-z-]+)'/g)) listened.add(name);
  const sent = new Set([...rust.matchAll(/\.emit\("([a-z-]+)"/g)].map((m) => m[1]));
  expect([...listened].filter((name) => !sent.has(name)), 'events nothing sends').toEqual([]);
});

for (const [page, own] of Object.entries(PAGES)) {
  test(`every element ${own.join(' and ')} looks up by id is in ${page}`, () => {
    const html = read(path.join(RENDERER, page));
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    // Elements the scripts make themselves, with an id they give them.
    for (const name of own) for (const [, id] of scripts[name].matchAll(/\.id = '([^']+)'/g)) ids.add(id);
    const missing = new Set();
    for (const name of own) {
      for (const [, id] of scripts[name].matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)) if (!ids.has(id)) missing.add(`${name}: ${id}`);
    }
    expect([...missing]).toEqual([]);
  });
}

test('the test backend\'s settings have the same fields as the real ones', () => {
  const body = /pub struct Settings \{([\s\S]*?)\n\}/.exec(read(path.join(RUST, 'settings.rs')))[1];
  // A field marked skip_serializing is only read from old settings files, so the renderer never sees it.
  const fields = [...body.matchAll(/((?:^\s+#\[[^\n]*\n)*)^\s+pub ([a-z0-9_]+):/gm)]
    .filter(([, attributes]) => !/skip_serializing(?!_if)/.test(attributes))
    .map((m) => m[2].replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase()));
  const fixture = Object.keys(fixtures.settings());
  expect(fixture.filter((k) => !fields.includes(k)), 'fields the backend no longer has').toEqual([]);
  expect(fields.filter((k) => !fixture.includes(k)), 'fields the fixture is missing (add them to fixtures.js)').toEqual([]);
});

test('every page keeps its scripts to its own origin, as the app requires', () => {
  for (const page of [...Object.keys(PAGES), 'replay.html']) {
    const html = read(path.join(RENDERER, page));
    const policy = /Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(policy, `${page} has a Content Security Policy`).toContain("script-src 'self'");
    expect(policy, `${page} allows no inline script`).not.toContain('unsafe-inline');
    expect([...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>/g)], `${page} has no inline scripts`).toEqual([]);
  }
});
