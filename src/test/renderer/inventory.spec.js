// Keeps the coverage honest: every button, box, switch and list in the app's pages must be used by a renderer
// test, and every test command and suite must be in docs/TESTING.md. A new control with no test fails here.
const fs = require('fs');
const path = require('path');
const { test, expect, RENDERER } = require('./helpers');

const ROOT = path.join(__dirname, '..', '..', '..');
const specs = fs.readdirSync(__dirname).filter((f) => f.endsWith('.spec.js'));
const specText = specs.filter((f) => f !== 'inventory.spec.js').map((f) => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
const coverage = fs.readFileSync(path.join(ROOT, 'docs', 'TESTING.md'), 'utf8');
const PAGES = { panel: 'index.html', editor: 'editor.html', share: 'share.html', studio: 'studio.html', replay: 'replay.html' };

/** The controls written in a page's HTML: [page, how a test finds it]. */
function controls(page) {
  const html = fs.readFileSync(path.join(RENDERER, PAGES[page]), 'utf8');
  return [...html.matchAll(/<(button|input|select|textarea)\b([^>]*)>/g)].map(([, , attrs]) => {
    const id = attrs.match(/\bid="([^"]+)"/)?.[1];
    if (id) return { name: `#${id}`, used: new RegExp(`[#'"\`]${id}(?![\\w-])`).test(specText) };
    const [, key, value] = attrs.match(/\b(data-[\w-]+)="([^"]*)"/) ?? [];
    if (key) return { name: `[${key}="${value}"]`, used: specText.includes(`${key}="${value}"`) || specText.includes(`${key}="\${`) };
    return { name: `<${attrs.trim()}>`, used: false };
  });
}

for (const page of Object.keys(PAGES)) {
  test(`every control on the ${page} page is used by a test`, () => {
    const found = controls(page);
    // The replay window is only a video with the player's own controls, which replay.spec.js checks.
    if (page !== 'replay') expect(found.length).toBeGreaterThan(0);
    expect(found.filter((c) => !c.used).map((c) => c.name)).toEqual([]);
  });
}

test('docs/TESTING.md names every renderer suite and every test command', () => {
  for (const spec of specs) expect(coverage, `${spec} is missing from docs/TESTING.md`).toContain(spec);
  const scripts = Object.keys(require(path.join(ROOT, 'package.json')).scripts).filter((s) => s.startsWith('test'));
  for (const script of scripts) expect(coverage, `npm run ${script} is missing from docs/TESTING.md`).toContain(`npm run ${script}`);
});
