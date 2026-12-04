// Checks privacy pause with the buffer on disk, and recording-only mode, on a colour card.
//   node src/test/privacy-buffer.js
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ffmpeg, sleep, check, finish, waitFor, startApp } = require('./harness');

const SETTINGS = { width: 1280, height: 720, fps: 30, bitrateKbps: 6000, testPattern: true, audioSources: [], micHotkey: '', markerHotkey: '', presets: [], recordHotkey: '' };

const near = (actual, wanted, early = 0.5, late = 2) => actual >= wanted - early && actual <= wanted + late;
const decodes = (file) => {
  const decode = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  return decode.status === 0 && !decode.stderr.trim();
};
const bufferFiles = (output) => {
  const dir = path.join(output, '.staging', 'buffer');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

async function privacyWithDiskBuffer() {
  // RAM holds 40 seconds with the buffer on disk, so a whole-buffer clip during the pause needs the disk's files.
  const session = await startApp({ ...SETTINGS, bufferSeconds: 90, diskBuffer: true });
  const { api, output } = session;
  const privacy = () => api.call('/test/engine/privacy', 'POST');
  try {
    await waitFor(async () => (await api.status()).bufferOnDisk, 10000, 'the buffer on disk');
    const started = Date.now();
    console.log('  filling the buffer for 65s');
    await sleep(65000);

    await privacy();
    const paused = await waitFor(async () => { const s = await api.status(); return s.privacyPaused && !s.bufferOnDisk && s; }, 10000, 'the privacy pause').catch(() => ({}));
    const beforePause = (Date.now() - started) / 1000;
    check('privacy pause stops the buffer on disk', paused.privacyPaused === true && paused.bufferOnDisk === false, JSON.stringify({ privacyPaused: paused.privacyPaused, bufferOnDisk: paused.bufferOnDisk }));
    const kept = bufferFiles(output);
    check('the files from before the pause stay', kept.length >= 1, kept.join(', '));

    await sleep(10000);
    check('nothing is written to disk during the pause', JSON.stringify(bufferFiles(output)) === JSON.stringify(kept), bufferFiles(output).join(', '));
    const whole = await api.clip(0);
    check('the whole pre-pause buffer saves from disk during the pause', near(whole.actualSeconds, beforePause, 5, 2), `${whole.actualSeconds.toFixed(2)}s of ${beforePause.toFixed(1)}s before the pause`);
    check('it decodes cleanly', decodes(whole.file));
    const short = await api.clip(10);
    check('a short clip saves from the frozen RAM replay', near(short.actualSeconds, 10), `${short.actualSeconds.toFixed(2)}s`);

    await privacy();
    const resumed = await waitFor(async () => { const s = await api.status(); return !s.privacyPaused && s.bufferOnDisk && s; }, 10000, 'resuming').catch(() => ({}));
    check('resuming starts the buffer on disk again', resumed.bufferOnDisk === true, JSON.stringify({ privacyPaused: resumed.privacyPaused, bufferOnDisk: resumed.bufferOnDisk }));
    check('the disk starts empty after the pause', bufferFiles(output).every((file) => !kept.includes(file)), bufferFiles(output).join(', '));
    await sleep(8000);
    const fresh = await api.clip(0);
    check('after resuming, the replay holds only what came after the pause', fresh.actualSeconds <= 12, `${fresh.actualSeconds.toFixed(2)}s`);
  } catch (e) {
    check('no exceptions in privacy pause', false, e.message);
  } finally {
    await session.stop();
  }
}

async function recordingOnly() {
  const session = await startApp({ ...SETTINGS, bufferSeconds: 30, recordingOnly: true });
  const { api } = session;
  try {
    await api.toggleRecord();
    const recording = await waitFor(async () => { const s = await api.status(); return s.recording && s.recordingOnly && !s.buffering && s; }, 15000, 'recording-only mode').catch(() => ({}));
    check('recording-only mode pauses the replay buffer', recording.recordingOnly === true && recording.buffering === false, JSON.stringify({ recording: recording.recording, buffering: recording.buffering }));
    await sleep(5000);
    await api.toggleRecord();
    const stopped = Date.now();
    const back = await waitFor(async () => { const s = await api.status(); return !s.recording && s.buffering && s; }, 15000, 'the replay buffer to resume').catch(() => ({}));
    const seconds = (Date.now() - stopped) / 1000;
    check('the replay buffer resumes when the recording stops', back.buffering === true && back.recordingOnly === false, `${seconds.toFixed(1)}s`);
    await sleep(6000);
    const clip = await api.clip(5);
    check('clips save after the recording', near(clip.actualSeconds, 5), `${clip.actualSeconds.toFixed(2)}s`);
  } catch (e) {
    check('no exceptions in recording-only mode', false, e.message);
  } finally {
    await session.stop();
  }
}

async function main() {
  await privacyWithDiskBuffer();
  await recordingOnly();
  finish();
}

main();
