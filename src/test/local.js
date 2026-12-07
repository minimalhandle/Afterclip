// Runs, one after another, every test that needs this PC rather than GitHub's machines: the real screen, real
// audio, real windows and real hardware. Build first with `npm run dist`, close your games, and run it from a
// normal, non-administrator terminal.
//   npm run test:local                 the tests GitHub can't run
//   npm run test:local -- --all        those, plus everything GitHub also runs, against this PC's build
//   npm run test:local -- --no-prompts never ask you to press or open anything (for leaving it to run)
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { exe } = require('./harness');

const args = process.argv.slice(2);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const ONLY_HERE = [
  ['test:capture', 'real desktop capture and a fullscreen window'],
  ['test:ui', 'the real panel and editor, real mouse, clipboard and screen pixels'],
  ['test:beeps', 'a real audio output device'],
  ['test:hardware', 'GPU encoders, a capture card, a controller, a Stream Deck and a real game', args.includes('--no-prompts') ? ['--no-prompts'] : []],
];
const ALSO_ON_GITHUB = [
  ['test:renderer', 'every window, button and setting against a stand-in backend'],
  ['test:plugin', 'the Stream Deck plugin against a fake Stream Deck'],
  ['test:media', 'afterclip-media.exe against ffmpeg'],
  ['test:e2e', 'the whole app on a colour card'],
  ['test:disk', 'the buffer on disk'],
  ['test:privacy', 'privacy pause and recording-only mode'],
];

if (!fs.existsSync(exe)) {
  console.error(`No build at ${exe}. Run npm run dist first, or set AFTERCLIP_APP_EXE.`);
  process.exit(1);
}
const suites = [...(args.includes('--all') ? ALSO_ON_GITHUB : []), ...ONLY_HERE];
const results = [];
for (const [script, what, extra = []] of suites) {
  console.log(`\n========== npm run ${script}: ${what}`);
  const started = Date.now();
  const run = spawnSync(npm, ['run', script, ...(extra.length ? ['--', ...extra] : [])], { stdio: 'inherit', shell: true, cwd: path.join(__dirname, '..', '..') });
  results.push({ script, ok: run.status === 0, minutes: ((Date.now() - started) / 60000).toFixed(1) });
}
console.log('\n========== Summary');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  npm run ${r.script}  (${r.minutes} min)`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
