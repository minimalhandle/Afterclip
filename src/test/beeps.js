// Checks that Afterclip's own beeps stay out of clips. Needs a working audio output device, and plays a few beeps.
//   node src/test/beeps.js
const { spawnSync } = require('node:child_process');
const { ffmpeg, sleep, check, finish, startApp } = require('./harness');

const SETTINGS = { width: 1280, height: 720, fps: 30, bitrateKbps: 6000, testPattern: true, micHotkey: '', markerHotkey: '', presets: [], recordHotkey: '', beepEnabled: true,
  audioSources: [{ kind: 'output', device: 'default', label: 'Desktop audio', mix: true, ownTrack: false, volume: 1 }] };

/** The loudest 100 ms of a clip's main mix around one pitch, in dB. A beep caught by desktop audio measures about -25. */
function loudest(file, pitch) {
  const r = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-map', '0:a:0', '-af', `bandpass=f=${pitch}:width_type=h:w=40,asetnsamples=4800,astats=metadata=1:reset=1,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level`, '-f', 'null', '-'], { encoding: 'utf8' });
  return Math.max(-200, ...[...r.stderr.matchAll(/RMS_level=(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -200 : Number(m[1]))));
}

async function main() {
  // With a moment after the press, the press's own beep plays before the clip ends.
  const session = await startApp({ ...SETTINGS, clipAfterSeconds: 2 });
  try {
    await sleep(12000);
    const first = await session.api.clip(8);
    await sleep(3000);
    const second = await session.api.clip(8);
    check('the press beep is kept out of its own clip', loudest(first.file, 660) < -55, `${loudest(first.file, 660).toFixed(1)} dB`);
    check('the saved beep is kept out of the next clip', loudest(second.file, 1320) < -55, `${loudest(second.file, 1320).toFixed(1)} dB`);
  } catch (e) {
    check('no exceptions checking beeps', false, e.message);
  } finally {
    await session.stop();
  }
  finish();
}

main();
