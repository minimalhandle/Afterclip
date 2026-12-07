// Checks the parts of Afterclip that need real hardware, which GitHub's machines don't have: each GPU encoder,
// a capture card, a game controller, a Stream Deck, and hooking a real game. Each check runs only when its
// hardware is there and says why it skipped otherwise. Clips go to a temp folder and are deleted at the end.
//   node src/test/hardware.js [--no-prompts] [--only=encoders,card,controller,streamdeck,game]
// The controller and game checks ask you to do something, such as press a button or open a game, and skip
// after a while if nothing happens. --no-prompts skips them straight away.
//   AFTERCLIP_TEST_CARD=<part of the card's name>  fails, rather than skips, when that card can't be recorded.
//   AFTERCLIP_TEST_GAME=<path to a game's exe>     opens that game for the game check instead of asking you to.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const WebSocket = require('ws');
const { root, ffmpeg, sleep, check, finish, waitFor, powershell, startApp } = require('./harness');

const DEBUG_PORT = 9335;
process.env.AFTERCLIP_DEBUG_PORT = String(DEBUG_PORT);
const args = process.argv.slice(2);
const prompts = !args.includes('--no-prompts') && process.stdin.isTTY;
const only = args.find((a) => a.startsWith('--only='))?.slice(7).split(',');
const wanted = (name) => !only || only.includes(name);
const skipped = [];
const skip = (name, why) => { skipped.push(`${name}: ${why}`); console.log(`skip  ${name}: ${why}`); };
// A colour card, so the encoder and controller checks never capture the screen or a microphone.
const COLOUR_CARD = { testPattern: true, width: 1280, height: 720, fps: 30, bitrateKbps: 6000, bufferSeconds: 20, audioSources: [],
  micHotkey: '', markerHotkey: '', starClipHotkey: '', recordHotkey: '', presets: [] };

/** Asks a question, resolving with what was typed, or null when nothing was by the timeout. */
function ask(question, ms = 60000) {
  if (!prompts) return Promise.resolve(null);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    const timer = setTimeout(() => { rl.close(); console.log(''); resolve(null); }, ms);
    rl.question(`\n>>> ${question} `, (answer) => { clearTimeout(timer); rl.close(); resolve(answer.trim()); });
  });
}

/** Runs a script in the real panel of a running test copy, through WebView2's debugging port. */
async function inPanel(session, expression) {
  // A panel that's only just opened may still be loading, which throws away a script run meanwhile, so it's
  // tried again, and it waits for the bridge to the app.
  const ready = `(async () => { for (let i = 0; i < 100 && !window.__TAURI__?.core; i++) await new Promise((r) => setTimeout(r, 100)); return ${expression}; })()`;
  let problem;
  for (let attempt = 0; attempt < 5; attempt++) {
    await session.api.call('/test/open/panel', 'POST');
    const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json())
      .find((t) => t.type === 'page' && /tauri\.localhost\/(index\.html)?$/.test(t.url)), 15000, 'the panel');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    try {
      const reply = await new Promise((resolve) => {
        ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.id === 1) resolve(m); });
        ws.once('close', () => resolve({ error: { message: 'the panel closed' } }));
        ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: ready, awaitPromise: true, returnByValue: true } }));
      });
      if (reply.result && !reply.result.exceptionDetails) return reply.result.result.value;
      problem = reply.error?.message ?? reply.result.exceptionDetails.exception?.description ?? reply.result.exceptionDetails.text;
    } finally {
      ws.close();
    }
    await sleep(1000);
  }
  throw new Error(`The panel didn't answer: ${problem}`);
}
const appState = (session) => inPanel(session, "window.__TAURI__.core.invoke('state')");

/** The codec, size and brightness of a saved video, read with ffmpeg. */
function probe(file) {
  const run = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-vf', 'signalstats,metadata=print:key=lavfi.signalstats.YMAX', '-frames:v', '30', '-f', 'null', '-'], { encoding: 'utf8' });
  const video = run.stderr.match(/Video: (\w+)[^\n]*?, (\d{2,5})x(\d{2,5})/);
  const brightest = Math.max(0, ...[...run.stderr.matchAll(/YMAX=(\d+)/g)].map((m) => Number(m[1])));
  const decodes = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  return { codec: video?.[1], width: Number(video?.[2]), height: Number(video?.[3]), brightest, decodes: decodes.status === 0 && !decodes.stderr.trim(), error: decodes.stderr.trim().slice(0, 200) };
}

async function encoders() {
  const gpus = JSON.parse(powershell('@(Get-CimInstance Win32_VideoController | ForEach-Object Name) | ConvertTo-Json -Compress') || '[]');
  const names = [].concat(gpus).join(', ');
  console.log(`GPUs: ${names || 'none found'}`);
  const vendors = [['nvenc', /nvidia/i, 'nvenc'], ['amd', /amd|radeon/i, 'amf'], ['qsv', /intel/i, 'qsv']].filter(([, re]) => re.test(names));
  if (!vendors.length) skip('GPU encoders', 'no NVIDIA, AMD or Intel graphics found');
  for (const [encoder, , id] of [...vendors, ['x264', null, 'x264']]) {
    for (const codec of encoder === 'x264' ? ['h264'] : ['h264', 'hevc', 'av1']) {
      const session = await startApp({ ...COLOUR_CARD, encoder, codec });
      try {
        const inUse = (await appState(session)).encoderInUse ?? '';
        const codecInUse = /av1/.test(inUse) ? 'av1' : /hevc|h265/.test(inUse) ? 'hevc' : 'h264';
        if (codec === 'av1' && !(inUse.includes(id) && codecInUse === 'av1')) {
          // Only recent GPUs encode AV1, and the app falls back to one that can, which is what it should do.
          skip(`${encoder} AV1`, `this GPU can't encode AV1, so Afterclip used ${inUse || 'another encoder'}`);
          continue;
        }
        check(`${encoder} ${codec} is the encoder in use`, inUse.includes(id) && codecInUse === codec, inUse);
        await sleep(8000);
        const clip = await session.api.clip(5);
        const video = probe(clip.file);
        check(`${encoder} ${codec} clip decodes`, video.decodes, video.error);
        check(`${encoder} ${codec} clip is ${codec}`, video.codec === codec, video.codec);
        check(`${encoder} ${codec} clip shows the colour card`, video.brightest > 100, `brightest ${video.brightest}`);
      } finally {
        await session.stop();
      }
    }
  }
}

const CARD_NAME = /capture|elgato|cam link|avermedia|live gamer|hd60|4k ?x|magewell|ripsaw|hdmi/i;

async function card() {
  const want = process.env.AFTERCLIP_TEST_CARD;
  const lister = await startApp(COLOUR_CARD);
  let choices;
  try {
    choices = await inPanel(lister, "window.__TAURI__.core.invoke('card_choices')");
  } finally {
    await lister.stop();
  }
  const found = (choices.cards ?? []).find((c) => (want ? c.name.toLowerCase().includes(want.toLowerCase()) : CARD_NAME.test(c.name)));
  if (!found) {
    if (want) check(`capture card "${want}" is listed`, false, (choices.cards ?? []).map((c) => c.name).join(', '));
    else skip('capture card', `none found among ${(choices.cards ?? []).map((c) => c.name).join(', ') || 'no video devices'}; set AFTERCLIP_TEST_CARD to name yours`);
    return;
  }
  console.log(`Capture card: ${found.name}`);
  const audio = (choices.audio ?? []).find((a) => a.name.toLowerCase().includes(found.name.toLowerCase().split(' ')[0])) ?? { id: '' };
  const session = await startApp({ ...COLOUR_CARD, testPattern: false, captureCard: true, captureCardDevice: found.id, captureCardAudio: audio.id,
    cardResolution: '1080', cardFps: 60, cardBitrateKbps: 20000, cardPauseWithoutSignal: false });
  try {
    const status = await waitFor(async () => { const s = await session.api.status(); return s.capture.mode === 'card' && s; }, 20000, 'card mode');
    check('records the card', status.cardOn && status.capture.mode === 'card');
    await sleep(10000);
    const now = (await session.api.status()).capture;
    if (now.noPicture || now.noSignal) {
      const why = now.noPicture ? 'another app has the card open' : 'the card shows no signal; turn on the console';
      if (want) check('the card sends a picture', false, why);
      else skip('capture card picture', why);
      return;
    }
    const clip = await session.api.clip(5);
    const video = probe(clip.file);
    check('card clip decodes', video.decodes, video.error);
    check('card clip is 1920×1080, whatever this monitor is', video.width === 1920 && video.height === 1080, `${video.width}×${video.height}`);
    check('card clip is named for the card', path.basename(clip.file).toLowerCase().startsWith(found.name.toLowerCase().slice(0, 6)), path.basename(clip.file));
    const shot = await (await session.api.call('/screenshot', 'POST')).json();
    check('card screenshot saves', shot.file && fs.existsSync(shot.file), JSON.stringify(shot));
    await session.api.call('/card/toggle', 'POST');
    await waitFor(async () => (await session.api.status()).capture.mode !== 'card', 20000, 'back to this PC');
    check('switches back to this PC', true);
  } finally {
    await session.stop();
  }
}

async function controller() {
  if (!prompts) return skip('controller', 'needs you to press buttons; run without --no-prompts');
  const session = await startApp({ ...COLOUR_CARD, controllerEnabled: true, controllerClip: 'r3', controllerClipSeconds: 5 });
  try {
    await sleep(6000);
    console.log('\n>>> Connect an Xbox, DualSense or Switch Pro controller and press any button on it. Waiting up to 60 seconds.');
    const seen = await waitFor(async () => { const { controllers } = await appState(session); return controllers?.length && controllers; }, 60000, 'a controller').catch(() => null);
    if (!seen) return skip('controller', 'none seen in 60 seconds');
    check('sees the controller', true, seen.join(', '));
    console.log('\n>>> Now click in the right stick (R3) to save a clip.');
    const clips = path.join(session.output, 'Clips');
    const saved = await waitFor(() => fs.existsSync(clips) && fs.readdirSync(clips).find((f) => f.endsWith('.mp4')), 45000, 'a clip from R3').catch(() => null);
    check('R3 on the controller saves a clip', !!saved, saved ?? 'no clip in 45 seconds');
  } finally {
    await session.stop();
  }
}

async function streamDeck() {
  const running = powershell("@(Get-Process StreamDeck -ErrorAction SilentlyContinue).Count").trim() !== '0';
  const installed = path.join(process.env.APPDATA ?? '', 'Elgato', 'StreamDeck', 'Plugins', 'com.afterclip.clips.sdPlugin', 'manifest.json');
  if (!running && !fs.existsSync(installed)) return skip('Stream Deck', 'the Stream Deck app isn\'t installed or running');
  check('Stream Deck app is running', running);
  if (!fs.existsSync(installed)) return check('Afterclip plugin is installed', false, 'open Afterclip and accept its Stream Deck offer');
  const ours = JSON.parse(fs.readFileSync(path.join(root, 'streamdeck', 'com.afterclip.clips.sdPlugin', 'manifest.json'), 'utf8')).Version;
  const theirs = JSON.parse(fs.readFileSync(installed, 'utf8')).Version;
  check('installed plugin is this version', ours === theirs, `installed ${theirs}, this build ${ours}`);
  // The plugin's keys talk to your own running Afterclip, not to a test copy, so this only reads its status.
  const yours = powershell('@(Get-Process afterclip -ErrorAction SilentlyContinue).Count').trim() !== '0';
  if (!yours) return skip('Stream Deck live status', 'your own Afterclip isn\'t running');
  const live = spawnSync(process.execPath, [path.join(__dirname, 'plugin-live-check.js')], { encoding: 'utf8', timeout: 60000 });
  check('plugin reads your running Afterclip', live.status === 0, (live.stdout + live.stderr).trim().slice(-300));
  if (prompts && running) {
    const answer = await ask('On your Stream Deck, do the Afterclip keys show live state (lit, with the buffer ring)? Type y or n, then Enter.', 60000);
    if (answer === null) skip('Stream Deck keys on the device', 'no answer');
    else check('keys show live state on the device', /^y/i.test(answer), answer);
  }
}

async function game() {
  const exe = process.env.AFTERCLIP_TEST_GAME;
  if (!exe && !prompts) return skip('real game capture', 'set AFTERCLIP_TEST_GAME, or run without --no-prompts to open a game yourself');
  // Real capture, with no microphone. The clip of the game is deleted when the check ends.
  const session = await startApp({ bufferSeconds: 30, audioSources: [], micHotkey: '', markerHotkey: '', starClipHotkey: '', recordHotkey: '', presets: [] });
  let launched;
  try {
    if (exe) launched = spawn(exe, [], { detached: true, stdio: 'ignore' });
    else console.log('\n>>> Open a game and play it in fullscreen. Waiting up to 3 minutes for Afterclip to hook it.');
    const hooked = await waitFor(async () => { const c = (await session.api.status()).capture; return ['game', 'fallback'].includes(c.mode) && c; }, 180000, 'a game').catch(() => null);
    if (!hooked) return skip('real game capture', 'no game was found in 3 minutes');
    check(`hooks ${hooked.app ?? 'the game'} directly`, hooked.mode === 'game', `${hooked.mode}${hooked.needsAdmin ? ', the game runs as administrator' : ''}`);
    console.log('  keep playing for 20 seconds');
    await sleep(20000);
    const clip = await session.api.clip(10);
    const video = probe(clip.file);
    check('game clip decodes', video.decodes, video.error);
    check('game clip isn\'t black', video.brightest > 40, `brightest ${video.brightest}`);
    check('game clip is named for the game', !/^(Desktop|Clip)_/.test(path.basename(clip.file)), path.basename(clip.file));
  } finally {
    if (launched) try { process.kill(launched.pid); } catch { /* closed already */ }
    await session.stop();
    if (!exe) console.log('\n>>> Done with the game check. You can close the game.');
  }
}

async function main() {
  if (os.platform() !== 'win32') throw new Error('These checks need Windows.');
  for (const [name, run] of [['encoders', encoders], ['card', card], ['controller', controller], ['streamdeck', streamDeck], ['game', game]]) {
    if (!wanted(name)) continue;
    console.log(`\n== ${name}`);
    try {
      await run();
    } catch (error) {
      check(`${name} ran`, false, error.message);
    }
  }
  if (skipped.length) console.log(`\nSkipped, for lack of hardware or an answer:\n  ${skipped.join('\n  ')}`);
  finish();
}

main().catch((error) => { console.error(error); process.exit(1); });
