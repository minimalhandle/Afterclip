// Drives the real panel and editor through WebView2's debugging port, and reads real pixels off the screen,
// because rendering checks that ask the window to draw itself can pass while the screen shows blank.
// Uses a colour card for video. Desktop audio is captured briefly, only to count tracks, then deleted.
//   node src/test/ui.js [screenshot folder]
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { ffmpeg, sleep, check, finish, waitFor, powershell, startApp } = require('./harness');

const PORT = 9333;
const PANEL_URL = /tauri\.localhost\/(index\.html)?$/;
process.env.AFTERCLIP_DEBUG_PORT = String(PORT);
const UPDATE_PORT = 9444;
process.env.AFTERCLIP_UPDATE_URL = `http://127.0.0.1:${UPDATE_PORT}/latest.json`;
const shots = process.argv.slice(2).find((arg) => !arg.startsWith('--'));

function windowInfo(pid) {
  const script = `Add-Type -AssemblyName System.Drawing;
Add-Type -Name V -Namespace N -MemberDefinition 'public delegate bool EP(System.IntPtr h, System.IntPtr l); [DllImport("user32.dll")] public static extern bool EnumWindows(EP f, System.IntPtr l); [DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(System.IntPtr h, System.Text.StringBuilder s, int n); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr h, out RECT r); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); public struct RECT { public int X0,Y0,X1,Y1; }';
[void][N.V]::SetProcessDPIAware(); $found = New-Object Collections.ArrayList;
$cb = [N.V+EP]{ param($h,$l) $o=[uint32]0; [void][N.V]::GetWindowThreadProcessId($h,[ref]$o); if ($o -eq ${pid} -and [N.V]::IsWindowVisible($h)) { $c=New-Object Text.StringBuilder 100; [void][N.V]::GetClassName($h,$c,100); if ("$c" -eq 'Tauri Window') { $t=New-Object Text.StringBuilder 100; [void][N.V]::GetWindowText($h,$t,100); $r=New-Object N.V+RECT; [void][N.V]::GetWindowRect($h,[ref]$r);
  $w=$r.X1-$r.X0; $hh=$r.Y1-$r.Y0; $b=New-Object Drawing.Bitmap($w,$hh); $g=[Drawing.Graphics]::FromImage($b); $g.CopyFromScreen($r.X0,$r.Y0,0,0,$b.Size); $g.Dispose(); $white=0;$n=0; for($y=30;$y -lt $hh-10;$y+=16){for($x=16;$x -lt $w-16;$x+=16){$p=$b.GetPixel($x,$y); if($p.R -gt 235 -and $p.G -gt 235 -and $p.B -gt 235){$white++}; $n++}}; $b.Dispose();
  [void]$found.Add(@{ title="$t"; x=$r.X0; y=$r.Y0; w=$w; h=$hh; whitePct=[math]::Round(100*$white/$n) }) } }; $true }.GetNewClosure();
[void][N.V]::EnumWindows($cb,[IntPtr]::Zero); ConvertTo-Json -Compress -InputObject @($found)`;
  return JSON.parse(powershell(script) || '[]');
}

class Page {
  static async open(match) {
    let seen = 'nothing listening on the debug port';
    const target = await waitFor(async () => {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      seen = list.map((t) => `${t.type} ${t.url}`).join(', ') || 'no pages';
      return list.find((t) => t.type === 'page' && match.test(t.url));
    }, 15000, `page ${match}`).catch((e) => { throw new Error(`${e.message}: saw ${seen}`); });
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return new Page(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.next = 1;
    this.pending = new Map();
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
    });
  }

  send(method, params = {}) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      // A page that dies or hangs mustn't stall the suite with the app still running.
      const timer = setTimeout(() => reject(new Error(`Page stopped answering: ${params.expression?.slice(0, 80) ?? method}`)), 20000);
      this.pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const { result } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  async shot(name) {
    if (!shots) return;
    const { result } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(result.data, 'base64'));
  }

  close() { this.ws.close(); }
}

const audioTracks = (file) => (spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true }).stderr.match(/Audio: aac/g) ?? []).length;
const lengthOf = (file) => {
  const m = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true }).stderr);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
};

async function checkEditing(panel, output, api) {
  const folder = path.join(output, 'Clips');
  fs.mkdirSync(folder, { recursive: true });
  const clip = path.join(folder, 'Original highlight.mp4');
  const draftsFile = path.join(path.dirname(output), 'edit-drafts.json');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=320x180:r=30:d=6',
    '-f', 'lavfi', '-i', 'sine=440:d=6', '-f', 'lavfi', '-i', 'sine=880:d=6', '-map', '0:v', '-map', '1:a', '-map', '2:a',
    '-vf', "drawbox=c=blue:t=fill:enable='eq(n,42)'", '-c:v', 'libx264', '-g', '120', '-sc_threshold', '0', '-c:a', 'aac', clip], { windowsHide: true });

  const open = (action, payload) => panel.eval(`window.afterclip.invoke(${JSON.stringify(action)}, ${JSON.stringify(payload)})`);
  const colorAtStart = (file) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', 'scale=1:1,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', '-'], { windowsHide: true });
  await open('open-share', { file: clip, game: 'Test' });
  const share = await Page.open(/share\.html/);
  try {
    await waitFor(() => share.eval("!$('share-tools').hidden && video.readyState >= 2"), 15000, 'the clip to load in Edit and share');
    await share.eval(`$('share-precise').click(); moveHandle('start', 1.4); moveHandle('end', 3.2);
      setLayout({ crop: 0.7, pins: [[0.2, 0.2, 0.3, 0.3]] }); setBlurRegion([0.1, 0.1, 0.2, 0.2]);
      $('redact-audio').value = 'bleep'; $('redact-from').value = '1.5'; $('redact-to').value = '2.5'; $('share-save-draft').click();`);
    await waitFor(() => share.eval("$('share-note').textContent.startsWith('Draft saved')"), 10000, 'the clip draft to save');
    check('the share draft is written to disk', JSON.parse(fs.readFileSync(draftsFile, 'utf8')).shares[clip].edit.start === 1.4);
    await share.eval('loadClip()');
    await share.eval("$('share-load-draft').click()");
    await waitFor(() => share.eval("$('share-note').textContent === 'Draft loaded.'"), 10000, 'the clip draft to load');
    check('the share draft restores trim, crop, pins and privacy edits', await share.eval(`preciseTrim() && start === 1.4 && end === 3.2
      && activeLayout.crop === 0.7 && activeLayout.pins.length === 1 && blurRegion[0] === 0.1
      && $('redact-audio').value === 'bleep' && $('redact-from').value === '1.5' && $('redact-to').value === '2.5'`));
    await share.eval("$('share-trim').click()");
    await waitFor(() => share.eval("$('share-note').textContent.startsWith('Saved ')"), 15000, 'the precise clip');
    const precise = path.join(folder, fs.readdirSync(folder).find((name) => name.includes('_precise_')));
    const [red, , blue] = colorAtStart(precise);
    check('precise trim starts after the cut even between keyframes', blue > 200 && red < 35);
    check('precise trim keeps the chosen duration and both audio tracks', Math.abs(lengthOf(precise) - 1.8) < 0.06 && audioTracks(precise) === 2);
    // With no game running, a precise export encodes on the graphics card. x264 writes its name into what it makes,
    // so a CPU encode shows. Only checked where nvidia-smi says there's an NVIDIA card to use.
    if (spawnSync('nvidia-smi', ['-L'], { windowsHide: true }).status === 0) {
      check('a precise export encodes on the graphics card', !fs.readFileSync(precise).includes('x264 - core'));
    }
  } finally { share.close(); }

  const second = path.join(folder, 'Second highlight.mp4');
  fs.linkSync(clip, second);
  await open('open-editor', [clip, second]);
  const editor = await Page.open(/editor\.html/);
  try {
    await waitFor(() => editor.eval("segments.length === 2 && gains.length === 2"), 15000, 'the clips and audio tracks in the editor');
    await editor.eval(`$('precise').click(); move(1, 0); select(segments[0].id); setTrim('start', 1.4); setTrim('end', 2.4);
      select(segments[1].id); setTrim('start', 2.2); setTrim('end', 3.2); gains[0] = 0.5; $('save-draft').click();`);
    await waitFor(() => editor.eval("$('message').textContent === 'Timeline draft saved.'"), 10000, 'the timeline draft to save');
    check('the timeline draft is written to disk', JSON.parse(fs.readFileSync(draftsFile, 'utf8')).timeline.segments.length === 2);
    await editor.eval("segments = []; currentId = null; gains = []; $('precise').checked = false; video.removeAttribute('src'); video.load(); renderSegments()");
    await editor.eval("$('load-draft').click()");
    await waitFor(() => editor.eval("$('message').textContent === 'Timeline draft loaded.'"), 10000, 'the timeline draft to load');
    check('the timeline draft restores order, trim, gain and export mode', await editor.eval(`segments[0].name === 'Second highlight.mp4'
      && segments[0].start === 1.4 && segments[1].end === 3.2 && gains[0] === 0.5 && $('precise').checked`));
    const before = new Set(fs.readdirSync(folder));
    await editor.eval("$('export').click()");
    await waitFor(() => editor.eval("$('message').textContent.startsWith('Saved ')"), 20000, 'the precise reel');
    const reel = path.join(folder, fs.readdirSync(folder).find((name) => !before.has(name)));
    check('the precise reel joins both ranges and preserves their audio tracks', Math.abs(lengthOf(reel) - 2) < 0.07 && audioTracks(reel) === 2);
  } finally { editor.close(); }

  for (let i = 0; i < 45; i++) fs.linkSync(clip, path.join(folder, `Other clip ${i}.mp4`));
  await panel.eval('setLibrary(true)');
  await waitFor(() => panel.eval("document.querySelectorAll('#media .item').length === 40 && !$('library-next').disabled"), 10000, 'the first library page');
  await panel.eval("$('library-next').click()");
  await waitFor(() => panel.eval("$('library-range').textContent.startsWith('41–')"), 10000, 'the second library page');
  await panel.eval("$('library-search').value = 'Original highlight'; $('library-search').dispatchEvent(new Event('input'))");
  await waitFor(() => panel.eval("document.querySelectorAll('#media .item').length === 2 && $('library-page').hidden"), 10000, 'the filtered library');
  check('library search reaches clips across pages', await panel.eval("[...document.querySelectorAll('#media .item-title')].some(e => e.textContent === 'Original highlight')"));

  const hdr = path.join(folder, 'HDR fixture.mp4');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=2',
    '-c:v', 'libx265', '-x265-params', 'pools=2:log-level=error', '-pix_fmt', 'yuv420p10le',
    '-color_primaries', 'bt2020', '-colorspace', 'bt2020nc', '-color_trc', 'smpte2084', hdr], { windowsHide: true });
  const hdrCut = await open('export-edit', { segments: [{ file: hdr, start: 0.4, end: 1.4 }], precise: true });
  const hdrInfo = spawnSync(ffmpeg, ['-hide_banner', '-i', hdrCut], { encoding: 'utf8', windowsHide: true }).stderr;
  check('precise trims preserve 10-bit HDR signalling', /Video: hevc.*yuv420p10le.*smpte2084/.test(hdrInfo));

  const settings = (await open('state')).settings;
  await open('save-settings', { ...settings, extendOnDoublePress: true });
  const first = await api.clip(1);
  await sleep(1200);
  const extension = await api.clip(1);
  check('a quick second press replaces footage it fully covers', !fs.existsSync(first.file) && fs.existsSync(extension.file));
  const beforeRestart = (await api.status()).bufferingSince;
  await open('save-settings', { ...settings, extendOnDoublePress: true, bufferSeconds: 5 });
  await waitFor(async () => {
    const status = await api.status();
    return status.buffering && status.bufferingSince !== beforeRestart;
  }, 20000, 'the five-second buffer');
  await sleep(6000);
  const earlier = await api.clip(5);
  await sleep(2000);
  const later = await api.clip(5);
  check('a quick second press keeps both clips when the buffer has rolled over', fs.existsSync(earlier.file) && fs.existsSync(later.file));
}

async function checkNewFeatures(panel, session) {
  const { api, output, home } = session;
  await waitFor(() => panel.eval('!!settings'), 5000, 'panel settings');
  await panel.eval("api.invoke('show-replay')");
  const replay = await Page.open(/replay\.html/);
  try {
    await waitFor(() => replay.eval("document.querySelector('video').readyState >= 2"), 10000, 'instant replay playback');
    check('instant replay plays a temporary video', fs.readdirSync(path.join(output, 'Clips')).length === 0);
    await panel.eval("api.invoke('show-replay')");
  } finally { replay.close(); }

  const started = await api.toggleRecord();
  check('starts recording with independent encoders', started.recording === true, JSON.stringify(started));
  await waitFor(() => panel.eval("!$('record-pause').hidden"), 10000, 'recording pause button');
  await sleep(1200);
  await panel.eval("api.invoke('pause-recording')");
  await waitFor(() => panel.eval("$('record-pause').textContent === 'Resume'"), 5000, 'recording pause');
  await sleep(1500);
  const replayClip = await api.clip(2);
  check('the replay buffer still saves during a recording pause', fs.existsSync(replayClip.file));
  await panel.eval("api.invoke('pause-recording')");
  await sleep(1500);
  await api.toggleRecord();
  await waitFor(async () => !(await api.status()).recording, 10000, 'recording to stop');
  const recordings = path.join(output, 'Recordings');
  const recording = path.join(recordings, fs.readdirSync(recordings).find((name) => name.endsWith('.mp4')));
  const count = await panel.eval(`api.invoke('share-video-tracks', ${JSON.stringify(recording)})`);
  check('the finished recording has gameplay and webcam video tracks', count === 2, String(count));
  const webcam = await panel.eval(`api.invoke('export-webcam', ${JSON.stringify(recording)})`);
  check('the synchronized webcam track exports to its own file', fs.existsSync(webcam));
  const colors = [recording, webcam].map((file) => [...execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', '0.25', '-i', file,
    '-vf', 'crop=2:2:(iw-2)/2:(ih-2)/2', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true }).subarray(0, 3)]);
  check('the first track is clean gameplay and the second contains the webcam image', colors[0][1] > colors[0][0] * 2 && colors[1][0] > colors[1][1] * 2, JSON.stringify(colors));
  const recordingDuration = lengthOf(recording);
  check('the recording omits the paused interval', recordingDuration > 1.8 && recordingDuration < 4.5, String(recordingDuration));

  const edit = { segments: [{ file: replayClip.file, start: 0, end: 1, speed: 0.5, freeze: 1 }], gains: [] };
  await panel.eval(`api.invoke('save-timeline-draft', ${JSON.stringify(edit)})`);
  const edited = await panel.eval(`api.invoke('export-edit', ${JSON.stringify(edit)})`);
  check('slow motion and freeze frame extend the selected segment', Math.abs(lengthOf(edited) - 3) < 0.2, String(lengthOf(edited)));

  const shots = path.join(output, 'Screenshots');
  fs.mkdirSync(shots, { recursive: true });
  const screenshot = path.join(shots, 'Screenshot_2026-01-01_12-00-00.png');
  powershell(`Add-Type -AssemblyName System.Drawing; $b = New-Object Drawing.Bitmap(800, 200); $g = [Drawing.Graphics]::FromImage($b); $g.Clear([Drawing.Color]::White); $font = New-Object Drawing.Font('Arial', 44); $g.DrawString('SCOREBOARD GOLD', $font, [Drawing.Brushes]::Black, 15, 15); $b.Save('${screenshot.replaceAll("'", "''")}', [Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $b.Dispose()`);
  await panel.eval("setLibrary(true); document.querySelector('[data-kind=screenshot]').click(); $('library-search').value = 'scoreboard gold'; $('library-search').oninput()");
  await waitFor(() => panel.eval(`media.some((item) => item.file === ${JSON.stringify(screenshot)})`), 60000, 'OCR match');
  check('finds text inside a screenshot by searching the library', true);

  await panel.eval(`api.invoke('set-favourite', { file: ${JSON.stringify(replayClip.file)}, on: true })`);
  const backup = path.join(home, 'backup.zip');
  const backedUp = await panel.eval(`api.invoke('backup-library', ${JSON.stringify(backup)})`);
  const draft = path.join(home, 'edit-drafts.json');
  fs.renameSync(draft, `${draft}.test-original`);
  if (fs.existsSync(`${draft}.bak`)) fs.renameSync(`${draft}.bak`, `${draft}.bak.test-original`);
  const restoreRoot = path.join(home, 'restored');
  const before = (await api.status()).bufferingSince;
  await panel.eval(`api.invoke('state').then((state) => api.invoke('save-settings', { ...state.settings, outputDir: ${JSON.stringify(restoreRoot)} }))`);
  await waitFor(async () => { const status = await api.status(); return status.buffering && status.bufferingSince !== before; }, 15000, 'restored library save location');
  const restored = await panel.eval(`api.invoke('restore-library', ${JSON.stringify(backup)})`);
  const restoredDraft = await panel.eval("api.invoke('load-timeline-draft')");
  const restoredMedia = await panel.eval("api.invoke('media-page', { kind: 'clip' })");
  check('restores media, favourites and draft paths into another library', restored === backedUp &&
    restoredDraft?.segments[0].file.startsWith(restoreRoot) && restoredDraft.segments[0].speed === 0.5 &&
    restoredMedia.items.some((item) => item.favourite), JSON.stringify({ backedUp, restored, restoredDraft }));
  const conflict = await panel.eval(`api.invoke('restore-library', ${JSON.stringify(backup)}).then(() => '', (error) => error.message)`);
  check('restore preserves existing files when a destination conflicts', /already exists/.test(conflict) && fs.existsSync(restoredDraft.segments[0].file));

  const choices = await panel.eval("api.invoke('capture-targets')");
  const monitor = choices.monitors.find((item) => item.id !== 'DUMMY');
  check('manual capture lists monitors and windows', !!monitor && choices.windows.length > 0);
  const target = { ...monitor, kind: 'monitor', region: [0, 0, 320, 180] };
  const applyTarget = async (target) => {
    const before = (await api.status()).bufferingSince;
    await panel.eval(`api.invoke('state').then((state) => api.invoke('save-settings', { ...state.settings, testPattern: false, cameraEnabled: false, isolatedWebcam: false, manualTarget: ${JSON.stringify(target)} }))`);
    await waitFor(async () => {
      const status = await api.status();
      return status.capture.mode === 'manual' && status.buffering && status.bufferingSince !== before;
    }, 20000, `pinned ${target.region ? 'region' : target.kind}`);
  };
  await applyTarget(target);
  check('a pinned monitor region starts and stays selected with the panel in focus', true);
  await applyTarget({ ...target, region: null });
  check('pins capture to a whole monitor', true);
  await api.call('/test/open/editor', 'POST');
  const window = await waitFor(() => panel.eval("api.invoke('capture-targets').then((choices) => choices.windows.find((item) => item.name.includes('Afterclip Editor')))"), 15000, 'the isolated editor to appear in the capture list');
  await applyTarget({ ...window, kind: 'window', region: null });
  check('pins capture to a specific window', true);
}

async function checkPerformance(panel, session) {
  const { api, output } = session;
  await waitFor(() => panel.eval('!!settings'), 5000, 'panel settings');
  const directSaves = () => panel.eval("api.invoke('stats').then((stats) => stats.directReplaySaves)");
  const before = await directSaves();
  const clip = await api.clip(2);
  check('exports a short replay directly from its retained packets', await directSaves() === before + 1 && lengthOf(clip.file) >= 1.7 && lengthOf(clip.file) < 3.2, JSON.stringify(clip));
  const audio = audioTracks(clip.file);
  check('direct export preserves all recorded audio tracks', audio === 2, String(audio));
  await panel.eval("api.invoke('open-studio')");
  const studio = await Page.open(/studio\.html/);
  try {
    await waitFor(() => studio.eval("typeof $ === 'function' && typeof $('measure-capture').onclick === 'function'"), 5000, 'the Tools controls');
    await studio.eval("$('measure-capture').click()");
    await waitFor(() => studio.eval("$('capture-reports').querySelector('table') !== null"), 12000, 'capture performance table');
    const report = await studio.eval("$('capture-reports').textContent");
    check('performance report samples capture and times a temporary replay', report.includes('Capture CPU') && /Replay saved in\d+ ms/.test(report) && await directSaves() === before + 2, report);
  } finally { studio.close(); }

  await api.toggleRecord();
  await waitFor(async () => (await api.status()).recording, 8000, 'performance recording');
  await sleep(2100);
  await api.toggleRecord();
  await waitFor(async () => !(await api.status()).recording, 8000, 'performance recording to finish');
  const recordings = path.join(output, 'Recordings');
  const recording = path.join(recordings, fs.readdirSync(recordings).find((name) => name.endsWith('.mp4')));
  const webcam = await panel.eval(`api.invoke('export-webcam', ${JSON.stringify(recording)})`);
  const fpsOf = (file) => Number(/([\d.]+) fps/.exec(spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true }).stderr)?.[1]);
  const tbrOf = (file) => Number(/([\d.]+) tbr/.exec(spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true }).stderr)?.[1]);
  check('webcam encoding stays at 30 FPS when gameplay is 120 FPS', tbrOf(webcam) === 30 && fpsOf(recording) >= 118, JSON.stringify({ gameplay: fpsOf(recording), webcam: tbrOf(webcam) }));

  const search = (name) => panel.eval(`api.invoke('media-page', { kind: 'clip', search: ${JSON.stringify(name)} }).then((page) => page.items)`);
  await search('');
  const renamed = path.join(output, 'Clips', 'Archive test.mp4');
  fs.renameSync(clip.file, renamed);
  await waitFor(async () => (await search('Archive test')).some((item) => item.file === renamed), 5000, 'catalogue to observe an external rename');
  check('library updates after a file changes outside Afterclip', true);
  const earlier = new Date(Date.now() - 2 * 86400000);
  fs.utimesSync(renamed, earlier, earlier);
  await waitFor(async () => (await search('Archive test'))[0]?.mtime < Date.now() - 86400000, 5000, 'catalogue to observe timestamp change');
  await panel.eval(`api.invoke('set-favourite', { file: ${JSON.stringify(renamed)}, on: true })`);

  const archive = fs.mkdtempSync(path.join(os.tmpdir(), 'afterclip-archive-test-'));
  const archiveRoot = path.join(archive, 'Afterclip Archive');
  const offline = path.join(archive, 'archive-offline');
  try {
    await panel.eval(`api.invoke('configure-media-archive', { folder: ${JSON.stringify(archive)}, days: 1 })`);
    check('moves eligible media to the archive', await panel.eval("api.invoke('run-media-archive')") === 1 && !fs.existsSync(renamed));
    const [archived] = await search('Archive test');
    check('archived media remains searchable and preserves favourites', archived.archived && archived.available && archived.favourite && fs.existsSync(archived.file));
    fs.renameSync(archiveRoot, offline);
    await panel.eval("api.invoke('run-media-archive')");
    check('the archive item stays searchable while its destination is offline', (await search('Archive test'))[0]?.available === false);
    fs.renameSync(offline, archiveRoot);
    const back = await panel.eval(`api.invoke('bring-media-back', ${JSON.stringify(archived.file)})`);
    check('brings an archived item back without immediately re-archiving it', back === renamed && fs.existsSync(back) && await panel.eval("api.invoke('run-media-archive')") === 0);
  } finally {
    await panel.eval("api.invoke('configure-media-archive', { folder: null, days: 0 })").catch(() => undefined);
    fs.rmSync(archive, { recursive: true, force: true });
  }
}

async function main() {
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const editingOnly = process.argv.includes('--editing-only');
  const captureSourceOnly = process.argv.includes('--capture-source-only');
  const newFeaturesOnly = process.argv.includes('--new-features-only');
  const performanceOnly = process.argv.includes('--performance-only');
  const session = await startApp({
    // An older seen version, as after an update, so the patch notes show.
    seenVersion: '1.0.0',
    bufferSeconds: 40, width: 1280, height: 720, fps: 30, bitrateKbps: 6000, testPattern: true, micHotkey: '', markerHotkey: '',
    ...(captureSourceOnly ? { captureCardDevice: 'Test card:fixture', toastEnabled: false, beepEnabled: false } : {}),
    ...(newFeaturesOnly ? { encoder: 'x264', width: 640, height: 360, resolution: 'custom', frameRate: 'custom',
      cameraDevice: 'test', cameraEnabled: true, isolatedWebcam: true, pauseableRecording: true, toastEnabled: false, beepEnabled: false } : {}),
    ...(performanceOnly ? { encoder: 'x264', width: 640, height: 360, fps: 120, resolution: 'custom', frameRate: 'custom',
      cameraDevice: 'test', cameraEnabled: true, isolatedWebcam: true, toastEnabled: false, beepEnabled: false } : {}),
    gameAudio: !editingOnly,
    audioSources: editingOnly ? [] : [{ kind: 'output', device: 'default', label: 'Desktop audio', mix: true, ownTrack: performanceOnly, muteWithKey: true }],
  });
  const { app, api, output } = session;
  let panel;
  let editor;
  try {
    await sleep(3000);
    check('starts with no window, in the tray only', windowInfo(app.pid).length === 0);

    await api.call('/test/panel-hold/on', 'POST');
    await api.call('/test/open/panel', 'POST');
    const opened = await waitFor(() => { const w = windowInfo(app.pid); return w.length && w; }, 12000, 'panel window');
    check('the panel opens', opened.length === 1);
    // White text and icons cover a few sample points. A blank page covers nearly all of them. The window is
    // see-through until its first frame arrives, so a white window behind it can show for a moment on a large screen.
    const painted = await waitFor(() => { const w = windowInfo(app.pid)[0]; return w && w.whitePct < 10 && w; }, 3000, 'the panel to paint').catch(() => null);
    check('panel is not blank on the real screen', !!painted, `first look ${opened[0].whitePct}% white, then ${painted?.whitePct ?? 'still blank'}%`);
    const area = JSON.parse(powershell(`Add-Type -Name A -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'; [void][N.A]::SetProcessDPIAware(); Add-Type -AssemblyName System.Windows.Forms; $w = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; @{ r = $w.Right; b = $w.Bottom } | ConvertTo-Json -Compress`));
    const edge = opened[0];
    check('panel is docked flush into the taskbar corner', edge.x + edge.w === area.r && edge.y + edge.h === area.b, `panel ends ${edge.x + edge.w},${edge.y + edge.h}, work area ends ${area.r},${area.b}, size ${edge.w}x${edge.h}`);

    panel = await Page.open(PANEL_URL);
    if (performanceOnly) {
      await checkPerformance(panel, session);
      panel.close();
      panel = null;
      await session.stop();
      finish();
      return;
    }
    if (newFeaturesOnly) {
      await checkNewFeatures(panel, session);
      panel.close();
      panel = null;
      await session.stop();
      finish();
      return;
    }
    if (captureSourceOnly) {
      await waitFor(() => panel.eval('!!settings'), 5000, 'capture settings');
      const button = "$('switch-capture-source')";
      const labelIs = (label) => panel.eval(`!$('capture-source').hidden && !${button}.disabled && ${button}.textContent === ${JSON.stringify(label)}`);
      const setEnabled = (enabled) => panel.eval(`$('captureCard').checked = ${enabled}; $('captureCard').onchange(); saveNow()`);
      const savedSettings = () => panel.eval("api.invoke('state').then((state) => state.settings)");
      const clips = () => fs.existsSync(path.join(output, 'Clips')) ? fs.readdirSync(path.join(output, 'Clips')).filter((name) => name.endsWith('.mp4')) : [];
      check('source switch is hidden with a saved device and capture card recording off', await panel.eval("$('capture-source').hidden"));
      await setEnabled(true);
      await waitFor(() => labelIs('Record this PC instead'), 5000, 'switch to this PC');
      await panel.eval("$('cardResolution').value = '1440'; $('cardFps').value = '120'; $('cardHdr').checked = true; $('cardAudioOwnTrack').checked = true; settings.cardAudioVolume = 1.25; $('capture-preset-name').value = 'Console preset'; $('capture-preset-save').click(); saveNow()");
      check('the named capture preset is persisted', (await savedSettings()).capturePresets.some((preset) => preset.name === 'Console preset' && preset.cardFps === 120));
      await panel.eval("$('cardResolution').value = '720'; $('cardFps').value = '30'; $('cardHdr').checked = false; $('cardAudioOwnTrack').checked = false; settings.cardAudioVolume = 0.75; saveNow()");
      await panel.eval("$('capture-preset-load').click(); saveNow()");
      const restored = await savedSettings();
      check('applying a preset restores card video and audio settings', restored.cardResolution === '1440' && restored.cardFps === 120 && restored.cardHdr && restored.cardAudioOwnTrack && restored.cardAudioVolume === 1.25);
      await panel.eval(`$('switch-replay').value = '30'; ${button}.onclick()`);
      check('switching to this PC keeps the setting on and offers the way back', await labelIs('Record the capture card') && await panel.eval("$('captureCard').checked && settings.recordThisPc"));
      check('switching to this PC saves the selected 30-second replay', clips().length === 1);
      await panel.eval('saveNow()');
      check('saving other settings keeps the PC selected', await labelIs('Record the capture card'));
      await panel.eval(`$('switch-replay').value = '0'; ${button}.onclick()`);
      check('the button switches back to the card', await labelIs('Record this PC instead'));
      check('switching back saves the whole replay as a second clip', clips().length === 2);
      const external = await api.call('/card/toggle', 'POST');
      check('the Stream Deck command switches the same source', external.ok && (await external.json()).cardOn === false);
      await waitFor(() => labelIs('Record the capture card'), 5000, 'the source button to follow the external switch');
      await setEnabled(false);
      await waitFor(() => panel.eval("$('capture-source').hidden"), 5000, 'source switch to hide');
      check('turning off the setting hides the switch', true);
      await setEnabled(true);
      await waitFor(() => labelIs('Record this PC instead'), 5000, 'capture card to be selected again');
      check('turning the setting back on selects the card', true);
      await api.toggleRecord();
      await waitFor(() => panel.eval(`${button}.disabled && status.recording`), 5000, 'the source switch to be disabled while recording');
      check('the switch is disabled during a full recording', true);
      await sleep(1300);
      await panel.eval("api.invoke('add-marker')");
      await sleep(1800);
      await panel.eval("api.invoke('add-marker')");
      await sleep(1300);
      await api.toggleRecord();
      await waitFor(async () => !(await api.status()).recording, 10000, 'recording to stop');
      const recordings = path.join(output, 'Recordings');
      const recording = await waitFor(() => fs.readdirSync(recordings).find((name) => name.endsWith('.mp4')), 10000, 'saved marked recording');
      const recordingFile = path.join(recordings, recording);
      const marks = await panel.eval(`api.invoke('recording-markers', ${JSON.stringify(recordingFile)})`);
      const first = marks.find((mark) => mark.title === 'Marker 1');
      const second = marks.find((mark) => mark.title === 'Marker 2');
      check('reads both embedded recording markers without the muxer placeholders', marks.length === 2 && first?.time > 0.5 && second?.time > first.time + 0.5, JSON.stringify(marks));
      await panel.eval("api.invoke('save-share-recipe', { name: 'Highlight test', action: 'compress', tracks: [0], even: false, maxMb: 3 })");
      await panel.eval(`api.invoke('open-share', { file: ${JSON.stringify(recordingFile)}, game: 'Test' })`);
      const share = await Page.open(/share\.html/);
      try {
        await waitFor(() => share.eval("!$('share-tools').hidden && !$('show-highlights').hidden"), 10000, 'recording highlight controls');
        await share.eval("$('show-highlights').click()");
        await waitFor(() => share.eval("$('highlight-markers').querySelectorAll('input').length >= 2"), 10000, 'embedded recording markers');
        await share.eval(`$('highlight-before').value = '0.5'; $('highlight-after').value = '0.5'; $('highlight-recipe').value = 'Highlight test';
          [...$('highlight-markers').querySelectorAll('input')].forEach((box) => box.click()); $('highlight-export').click()`);
        await waitFor(() => share.eval('!busy'), 30000, 'highlight exports');
        const summary = await share.eval("$('share-note').textContent");
        const details = await share.eval("[...$('highlight-markers').querySelectorAll('.note')].map((item) => item.textContent)");
        check('exports both recording markers and runs the recipe for each', summary.startsWith('Saved 2 of 2 highlights') && clips().filter((name) => /Marker [12]_3MB\.mp4$/.test(name)).length === 2,
          `${summary} ${details.join(' | ')}`);
      } finally {
        share.close();
      }
      panel.close();
      panel = null;
      await session.stop();
      finish();
      return;
    }
    if (editingOnly) {
      await checkEditing(panel, output, api);
      panel.close();
      panel = null;
      await session.stop();
      finish();
      return;
    }
    const studioSmoke = process.argv.includes('--studio-only');
    if (studioSmoke || process.argv.includes('--share-only')) {
      const clip = path.join(output, 'Clips', 'Share smoke.mp4');
      fs.mkdirSync(path.dirname(clip), { recursive: true });
      execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=8',
        '-f', 'lavfi', '-i', 'sine=440:d=8', '-c:v', 'libx264', '-c:a', 'aac', clip], { windowsHide: true });
      await panel.eval('refresh()');
      await waitFor(() => panel.eval("!!document.querySelector('#media .item .more')"), 10000, 'the clip card');
      const sourceLabels = await panel.eval(`(() => {
        const originalChoices = audioChoices;
        const originalSources = settings.audioSources;
        try {
          audioChoices = { inputs: [{ id: 'cable-a', name: 'Cable-A Output', sleekmeeterName: 'Discord' },
            { id: 'mic', name: 'USB microphone' }], outputs: [], apps: [] };
          settings.audioSources = [{ kind: 'input', device: 'cable-a', label: 'Cable-A Output', mix: true }];
          renderAudio();
          return { names: [...document.querySelector('#audio-list select').options].map((option) => option.text),
            savedLabel: settings.audioSources[0].label, id: document.querySelector('#audio-list select').value };
        } finally {
          audioChoices = originalChoices;
          settings.audioSources = originalSources;
          renderAudio();
        }
      })()`);
      check('Sleekmeeter aliases display without changing the capture source', sourceLabels.names.join('|') === 'Discord|USB microphone' && sourceLabels.savedLabel === 'Cable-A Output' && sourceLabels.id === 'cable-a');
      await panel.eval("document.querySelector('#media .item .more').click()");
      const options = await panel.eval("[...document.querySelectorAll('.menu button')].map((button) => button.textContent)");
      check('the clip menu has five entries', options.join('|') === 'Edit and share|Rename|Tags|Show in folder|Delete', options.join(', '));
      await panel.eval("[...document.querySelectorAll('.menu button')].find((button) => button.textContent === 'Edit and share').click()");
      const sharePage = await Page.open(/share\.html/);
      try {
        await waitFor(() => sharePage.eval("!document.getElementById('share-tools').hidden && document.getElementById('share-video').readyState >= 2"), 15000, 'the share window to load and decode video');
        check('clips without existing bookmarks omit the Bookmarks button', await sharePage.eval("document.getElementById('show-bookmarks').hidden"));
        check('Edit and share opens with a playable clip and a wide timeline', await sharePage.eval("innerWidth >= 1000 && document.getElementById('trim').getBoundingClientRect().width >= 900"));
        await sharePage.eval("document.getElementById('trim-start').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true })); document.getElementById('share-trim').click()");
        await waitFor(() => sharePage.eval("document.getElementById('share-note').textContent.startsWith('Saved ')"), 15000, 'a trimmed copy');
        check('the trim button writes a separate clip', fs.readdirSync(path.dirname(clip)).some((name) => name.endsWith('_trim.mp4')));
        await sharePage.eval("document.getElementById('show-layout').click(); const crop = document.getElementById('layout-crop'); crop.value = '80'; crop.oninput(); document.getElementById('layout-pin').click()");
        const pin = await sharePage.eval("const rect = document.getElementById('pin-selection').getBoundingClientRect(); ({ x: rect.x + rect.width * 0.3, y: rect.y + rect.height * 0.35 })");
        await sharePage.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pin, button: 'left', buttons: 1, clickCount: 1 });
        await sharePage.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pin.x + 70, y: pin.y + 50, button: 'left', buttons: 1 });
        await sharePage.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pin.x + 70, y: pin.y + 50, button: 'left', buttons: 0, clickCount: 1 });
        await waitFor(() => sharePage.eval("document.getElementById('share-note').textContent.startsWith('Region pinned')"), 5000, 'a pinned region');
        await sharePage.eval("document.getElementById('layout-save').click()");
        await waitFor(() => sharePage.eval("document.getElementById('share-note').textContent.startsWith('Saved vertical layout')"), 10000, 'a saved vertical layout');
        await sharePage.eval("document.getElementById('share-vertical').click()");
        await waitFor(() => sharePage.eval("document.getElementById('share-note').textContent.startsWith('Saved Share smoke_vertical')"), 20000, 'a vertical export');
        await sharePage.eval("document.getElementById('show-recipes').click(); document.getElementById('recipe-name').value = 'Smoke recipe'; document.getElementById('recipe-size').value = '3'; document.getElementById('recipe-save').click()");
        await waitFor(() => sharePage.eval("document.getElementById('recipe-list').value === 'Smoke recipe'"), 10000, 'a saved recipe');
        await sharePage.eval("document.getElementById('recipe-run').click()");
        await waitFor(() => sharePage.eval("document.getElementById('share-note').textContent.startsWith('Recipe finished.')"), 20000, 'a finished recipe');
        check('saved recipes apply the file size target', fs.readdirSync(path.dirname(clip)).some((name) => name.endsWith('_3MB.mp4')));
        const recipeResponse = await api.call('/last-clip/recipe?name=Smoke%20recipe', 'POST');
        check('the Stream Deck API runs a saved recipe by name', recipeResponse.ok && /_3MB\.mp4$/.test((await recipeResponse.json()).file));
        if (process.env.AFTERCLIP_ANGLE_FIXTURE) {
          const angleSource = path.join(path.dirname(clip), 'Angle smoke.mp4');
          fs.copyFileSync(process.env.AFTERCLIP_ANGLE_FIXTURE, angleSource);
          await panel.eval(`window.afterclip.invoke('open-share', ${JSON.stringify({ file: angleSource, game: 'Angle smoke' })})`);
          await waitFor(() => sharePage.eval("document.getElementById('share-name').textContent === 'Angle smoke.mp4' && !document.getElementById('share-tools').hidden"), 15000, 'the angle fixture');
          const angle = path.join(path.dirname(clip), 'Second angle.mp4');
          execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', angleSource, '-vf', 'negate', '-c:v', 'libx264', '-af', 'adelay=700:all=1,volume=0.5',
            '-c:a', 'aac', angle], { windowsHide: true });
          const match = await sharePage.eval(`window.afterclip.invoke('pick-angle', ${JSON.stringify(angle)}).then(() => window.afterclip.invoke('sync-angle', ${JSON.stringify(angleSource)}))`);
          check('audio matching finds the second angle despite a volume change', Math.abs(match.offset - 0.7) < 0.08, JSON.stringify(match));
          if (studioSmoke) {
            const replay = await sharePage.eval(`window.afterclip.invoke('export-angles', ${JSON.stringify({
              file: angleSource, start: 0, end: 5, offset: match.offset, cuts: [{ time: 2, angle: 2 }, { time: 4, angle: 1 }], continuousAudio: true,
            })})`);
            check('angle edits export with continuous audio', fs.existsSync(replay) && /_angles_/.test(replay));
            const color = (time) => execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', String(time), '-i', replay,
              '-vf', 'scale=1:1,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', '-'], { windowsHide: true });
            const first = color(1);
            const second = color(3);
            check('the rendered replay changes picture at an angle cut', Math.abs(first[0] - second[0]) > 100);
          }
        }
        if (studioSmoke) {
          const invoke = (name, payload) => sharePage.eval(`window.afterclip.invoke(${JSON.stringify(name)}, ${JSON.stringify(payload)})`);
          const redacted = await invoke('render-clip', { file: clip, start: 0, end: 4, vertical: false,
            blur: { rect: [0.15, 0.15, 0.4, 0.4], from: 1, to: 3 }, audio: { track: 0, bleep: true, from: 1, to: 3 } });
          check('a timed blur and bleep export together', fs.existsSync(redacted));
          const frequency = (time) => {
            const pcm = execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', String(time), '-i', redacted,
              '-t', '0.25', '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { windowsHide: true });
            let crossings = 0;
            for (let i = 2; i < pcm.length; i += 2) {
              if (pcm.readInt16LE(i - 2) < 0 && pcm.readInt16LE(i) >= 0) crossings++;
            }
            return crossings * 4;
          };
          const cleanFrequency = frequency(0.25);
          const beepFrequency = frequency(1.5);
          check('the bleep replaces audio only inside its interval', Math.abs(cleanFrequency - 440) < 25 && Math.abs(beepFrequency - 950) < 25, cleanFrequency + '/' + beepFrequency + ' Hz');
          await invoke('control-batch', [true, false, null]);
          await invoke('enqueue-batch', { files: [clip], recipe: 'Smoke recipe' });
          check('the batch queue waits while paused', (await invoke('studio-state')).jobs[0].status === 'waiting');
          await invoke('control-batch', [false, false, null]);
          await waitFor(async () => (await invoke('studio-state')).jobs[0].status === 'done', 20000, 'the batch export');
          check('the batch queue finishes a saved recipe', true);
          const phone = await invoke('phone-share', clip);
          const response = await fetch(phone + '/video', { headers: { Range: 'bytes=0-63' } });
          check('the temporary phone link supports partial video playback', response.status === 206 && Buffer.from(await response.arrayBuffer()).equals(fs.readFileSync(clip).subarray(0, 64)));
          check('the phone landing page has a download link', /Download clip/.test(await (await fetch(phone)).text()));
          await invoke('stop-phone-share');
          await invoke('configure-recovery', [60, 500]);
          await invoke('checkpoint-now');
          await api.call('/test/engine/crash', 'POST');
          await waitFor(async () => (await invoke('studio-state')).previousReplay, 10000, 'the checkpoint to survive the engine crash');
          check('a checkpoint survives an engine crash and restores into the library', fs.existsSync(await invoke('restore-replay')));
          await invoke('configure-recovery', [0, 500]);
          await waitFor(async () => (await api.status()).buffering, 20000, 'capture to recover from the engine crash');
          const folder = path.join(session.home, 'incoming');
          fs.mkdirSync(folder);
          const imported = path.join(folder, 'From another recorder.mp4');
          fs.copyFileSync(clip, imported);
          check('import copies an external clip into the library', (await invoke('import-clips', [imported])).count === 1 && fs.existsSync(path.join(path.dirname(clip), path.basename(imported))));
          await invoke('set-watch-folder', [true, folder]);
          await sleep(2500);
          const incoming = 'Watched example.mp4';
          fs.copyFileSync(clip, path.join(folder, incoming));
          await waitFor(() => fs.existsSync(path.join(path.dirname(clip), incoming)), 15000, 'watch folder import');
          check('a watched folder imports a finished clip', true);
          const audio = await invoke('test-audio-tracks');
          check('the audio setup test reads actual replay tracks', audio.length > 0 && audio.some((track) => 'db' in track));
          await panel.eval("document.getElementById('open-studio').click()");
          const studioPage = await Page.open(/studio\.html/);
          try {
            await waitFor(() => studioPage.eval("document.getElementById('recovery-latest').textContent.length > 0"), 10000, 'the Tools window');
            check('Tools opens through the main panel', await studioPage.eval("document.getElementById('watch-path').textContent.includes('incoming')"));
            check('automatic game-event setup is absent from Tools', await studioPage.eval("!document.querySelector('#bookmark-log, #cs2-setup')"));
          } finally {
            studioPage.close();
          }
          const before = (await api.status()).bufferingSince;
          await panel.eval("window.afterclip.invoke('state').then((state) => window.afterclip.invoke('save-settings', { ...state.settings, testPattern: false, gameProfiles: [{ exe: 'guarded-test.exe', name: 'Guarded test', capturePrivacy: true }] }))");
          await waitFor(async () => { const status = await api.status(); return status.buffering && status.bufferingSince !== before; }, 20000, 'privacy capture restart');
          const shot = await (await api.call('/screenshot', 'POST')).json();
          const pixels = execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', shot.file, '-vf', 'scale=32:18,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', '-'], { windowsHide: true });
          check('capture privacy blocks the desktop from entering the video', pixels.length === 32 * 18 * 3 && pixels.every((value) => value < 10), 'brightest sample ' + Math.max(...pixels));
        }
      } finally {
        sharePage.close();
      }
      panel.close();
      panel = null;
      await session.stop();
      finish();
      return;
    }
    await waitFor(() => panel.eval("document.getElementById('capture-title').textContent.includes('primary') || document.getElementById('capture-title').textContent.length > 0"), 5000, 'status');
    await waitFor(() => panel.eval("!document.getElementById('save-clip').disabled"), 15000, 'save button');
    const version = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version;
    check('patch notes show after an update', await panel.eval(`!document.getElementById('whats-new').hidden && document.getElementById('whats-new-title').textContent.includes('${version}') && document.querySelectorAll('#whats-new-notes li').length > 0`));
    await panel.shot('0-whats-new');
    await panel.eval("document.getElementById('whats-new-close').click()");
    await waitFor(() => panel.eval("document.getElementById('whats-new').hidden"), 5000, 'the patch notes to close');
    const seen = JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8')).seenVersion;
    check('closed patch notes stay closed', seen === version, seen);
    check('Settings still has the patch notes', await panel.eval("!document.getElementById('version-notes').hidden && document.querySelectorAll('#version-notes li').length > 0"));
    check('panel shows buffer summary', /buffer/.test(await panel.eval("document.getElementById('summary').textContent")));
    check('buffer reads in minutes', (await panel.eval("document.getElementById('bufferMinutes').value")) === '0.67');
    await panel.shot('1-panel-empty');

    // Watches from before the click, because the popup only lasts a moment.
    const toastWatch = spawn('powershell', ['-NoProfile', '-Command', `Add-Type -Name T -Namespace N -MemberDefinition '[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern System.IntPtr FindWindow(string c, string t);'; $end = (Get-Date).AddSeconds(35); while ((Get-Date) -lt $end) { if ([N.T]::FindWindow('AfterclipToast', 'Afterclip') -ne [IntPtr]::Zero) { 'True'; exit }; Start-Sleep -Milliseconds 100 }; 'False'`], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const toastSeen = new Promise((resolve) => { let out = ''; toastWatch.stdout.on('data', (d) => { out += d; }); toastWatch.on('close', () => resolve(out.trim())); });
    console.log('  letting the buffer fill');
    await sleep(14000);
    await panel.eval("document.getElementById('save-clip').click()");
    await waitFor(() => panel.eval("document.querySelectorAll('#media .item').length === 1"), 15000, 'clip in list');
    check('Save button creates a clip in the list', true);
    const toasts = await toastSeen;
    check('a saved clip shows the popup', toasts === 'True', toasts);
    check('the glass shines when a clip saves', await panel.eval("document.getElementById('capture-card').classList.contains('saved')"));
    const bar = await panel.eval("({ filled: parseFloat(document.getElementById('buffer-filled').style.width), kept: parseFloat(document.getElementById('buffer-kept').style.width), time: document.getElementById('buffer-time').textContent })");
    check('the bar shows the buffer filling and the selected length', bar.filled > 0 && bar.kept > 0 && bar.kept <= bar.filled && /^0:\d\d$/.test(bar.time), JSON.stringify(bar));
    // Frames being lost, faked by what the panel hears from the app: it warns, then clears when they stop.
    await panel.eval("(() => { const real = window.afterclip.invoke; window.realInvoke = real; let bad = 0; window.afterclip.invoke = async (name, arg) => { const answer = await real(name, arg); if (name === 'stats' && window.fakeLoss) { bad += 100; return { ...answer, renderLagged: bad, renderTotal: bad * 2 }; } return answer; }; window.fakeLoss = true; })()");
    // Run directly, because the panel only checks by itself while it has focus.
    await panel.eval('pollStats().then(() => pollStats())');
    await waitFor(() => panel.eval("document.getElementById('buffer-note').textContent === 'Losing frames'"), 8000, 'the lost frames warning');
    check('the card warns when frames are being lost', await panel.eval("document.getElementById('buffer-note').classList.contains('warn') && /GPU is too busy/.test(document.getElementById('buffer-note').title)"));
    await panel.shot('2c-panel-losing-frames');
    await panel.eval("window.fakeLoss = false; window.afterclip.invoke = window.realInvoke");
    await panel.eval('pollStats().then(() => pollStats())');
    await waitFor(() => panel.eval("document.getElementById('buffer-note').textContent !== 'Losing frames'"), 8000, 'the warning to clear');
    check('the warning clears when frames stop being lost', true);
    await waitFor(() => panel.eval("!!document.querySelector('#media img')?.src"), 10000, 'thumbnail');
    check('clip shows a thumbnail and length', /\d:\d\d/.test(await panel.eval("document.querySelector('#media .length').textContent")));
    await panel.shot('2-panel-clip');

    // A second and third clip, then one more than the home screen shows.
    for (let i = 0; i < 5; i++) await api.clip(2);
    await waitFor(() => panel.eval("/View all \\(6\\)/.test(document.getElementById('view-all').textContent)"), 8000, 'the sixth clip');
    check('home shows only the five newest clips', (await panel.eval("document.querySelectorAll('#media .item').length")) === 5);
    // The rows should fill the panel, and a message should float over them instead of moving them.
    check('all five fit without scrolling', await panel.eval("(() => { const m = document.getElementById('media'); return m.scrollHeight <= m.clientHeight; })()"));
    const fit = await panel.eval("(() => { const m = document.getElementById('media').getBoundingClientRect(); const items = document.querySelectorAll('#media .item'); const banner = document.getElementById('banner'); const before = items[0].getBoundingClientRect().top; const shown = banner.hidden; banner.hidden = false; banner.textContent ||= 'Test'; const after = items[0].getBoundingClientRect().top; banner.hidden = shown; return { spare: m.bottom - items[items.length - 1].getBoundingClientRect().bottom, moved: after - before }; })()");
    check('five rows fill the panel', fit.spare >= 0 && fit.spare <= 16, JSON.stringify(fit));
    check('a message does not move the clips', fit.moved === 0, JSON.stringify(fit));
    await panel.shot('2a-panel-five-clips');
    await waitFor(() => panel.eval("document.querySelectorAll('#media .thumb img[src]').length === 5"), 8000, 'all five thumbnails').catch(() => undefined);
    check('all five home clips show a thumbnail', (await panel.eval("document.querySelectorAll('#media .thumb img[src]').length")) === 5);
    // Drawn, not just asked for: a blocked or broken picture leaves the src set with nothing drawn.
    await waitFor(() => panel.eval("[...document.querySelectorAll('#media .thumb img[src]')].every((i) => i.complete && i.naturalWidth > 0)"), 8000, 'the thumbnails to load').catch(() => undefined);
    check('the thumbnails are drawn', await panel.eval("[...document.querySelectorAll('#media .thumb img[src]')].every((i) => i.complete && i.naturalWidth === 320)"));
    await panel.eval("document.getElementById('view-all').click()");
    await waitFor(() => panel.eval("document.querySelectorAll('#media .item').length >= 6"), 5000, 'the library to load');
    const library = await panel.eval("({ items: document.querySelectorAll('#media .item').length, grid: getComputedStyle(document.getElementById('media')).display, ring: getComputedStyle(document.getElementById('capture-card')).display, editor: !document.getElementById('open-editor').hidden })");
    check('View all opens every clip in a grid, with the editor link', library.items === 6 && library.grid === 'grid' && library.ring === 'none' && library.editor, JSON.stringify(library));
    await panel.shot('2b-library');

    // Copy Last Clip, keeping whatever text was on the clipboard before.
    const oldClipboard = powershell('Get-Clipboard -Raw');
    const clipFile = (await (await api.call('/last-clip/copy', 'POST')).json()).file;
    const copied = powershell('(Get-Clipboard -Format FileDropList).FullName');
    if (oldClipboard) execFileSync('powershell', ['-NoProfile', '-Command', '$input | Set-Clipboard'], { input: oldClipboard, windowsHide: true });
    check('Copy Last Clip puts the clip on the clipboard', copied.toLowerCase() === clipFile.toLowerCase(), copied);
    const refused = await panel.eval("window.afterclip.invoke('start-drag', 'C:\\\\Windows\\\\win.ini').then(() => 'allowed', (e) => e.message)");
    check('dragging refuses files outside your clips', /Not a Afterclip file/.test(refused), refused);

    // Thumbnails live with the app's data, and only clips, recordings and a hidden .staging stay in the save folder.
    await waitFor(() => fs.existsSync(path.join(session.home, 'thumbs')) && fs.readdirSync(path.join(session.home, 'thumbs')).some((f) => f.endsWith('.jpg')), 15000, 'a thumbnail in the app data');
    check('thumbnails are kept in the app data', true);
    check('the save folder holds only clips, recordings, screenshots and .staging', fs.readdirSync(output).sort().join() === '.staging,Clips,Recordings,Screenshots', fs.readdirSync(output).join());
    check('.staging is hidden', /Hidden/.test(powershell(`(Get-Item -Force '${path.join(output, '.staging')}').Attributes`)));
    check('window data is kept in the app data', fs.existsSync(path.join(session.home, 'webview', 'EBWebView')));

    // Per-game settings, with a pretend game: its profile applies, it auto-records, and both end when it closes.
    const base = await panel.eval("window.afterclip.invoke('state').then((s) => s.settings)");
    const profiled = { ...base, gameProfiles: [{ exe: 'pretend.exe', name: 'Pretend', bufferSeconds: 25, autoRecord: true }] };
    await panel.eval(`window.afterclip.invoke('save-settings', ${JSON.stringify(profiled)})`);
    await api.call('/test/game/pretend.exe', 'POST');
    const activeState = () => panel.eval("window.afterclip.invoke('state').then((s) => ({ profile: s.activeProfile ?? null, buffer: s.activeBufferSeconds, recording: s.status.recording, buffering: s.status.buffering }))");
    await waitFor(async () => { const s = await activeState(); return s.profile === 'pretend.exe' && s.buffer === 25 && s.buffering; }, 30000, 'the game profile');
    check('a game profile changes the buffer while the game runs', true);
    await waitFor(async () => (await activeState()).recording, 15000, 'auto-record');
    check('auto-record starts when the game opens', true);
    check('the panel follows the profile buffer', /profile · 25s buffer/.test(await panel.eval("document.getElementById('summary').textContent")));
    await api.call('/test/game/', 'POST');
    await waitFor(async () => !(await activeState()).recording, 20000, 'auto-record to stop');
    check('auto-record stops when the game closes', true);
    await waitFor(async () => { const s = await activeState(); return s.profile === null && s.buffer === base.bufferSeconds && s.buffering; }, 40000, 'normal settings to return');
    check('normal settings return after the game closes', true);
    await panel.eval(`window.afterclip.invoke('save-settings', ${JSON.stringify(base)})`);
    const savedProfile = JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8'));
    check('the game profile never overwrites normal settings', savedProfile.bufferSeconds === base.bufferSeconds);
    await sleep(1500);
    await waitFor(() => panel.eval("window.afterclip.invoke('state').then((s) => s.status.buffering)"), 20000, 'capture after profile test');
    await sleep(6000);
    await api.clip(2);

    // A game session that saves a clip leaves a card on the home page, which opens just that session's clips.
    await api.call('/test/game/pretend.exe', 'POST');
    await sleep(5000); // The game watcher looks every 2 seconds.
    await api.clip(2);
    await api.call('/test/game/', 'POST');
    await waitFor(() => panel.eval("window.afterclip.invoke('state').then((s) => !!s.lastSession)"), 20000, 'the game session to end');
    check('the session card stays out of View all', await panel.eval("document.getElementById('session').hidden"));
    await panel.eval("document.getElementById('library-back').click()");
    await waitFor(() => panel.eval("!document.getElementById('session').hidden"), 5000, 'the session card');
    await panel.shot('2c-session-card');
    const sessionText = await panel.eval("document.getElementById('session-text').textContent");
    check('a game session that saved clips leaves a card', /: 1 clip$/.test(sessionText), sessionText);
    await panel.eval("document.getElementById('session-review').click()");
    await waitFor(() => panel.eval("!$('session-filter').hidden && document.querySelectorAll('#media .item').length === 1"), 5000, 'the session results');
    const reviewed = await panel.eval("document.querySelectorAll('#media .item').length");
    check('Review shows only that session\'s clips', reviewed === 1 && !(await panel.eval("document.getElementById('session-filter').hidden")), String(reviewed));
    await panel.eval("document.getElementById('session-filter').click()");
    await waitFor(() => panel.eval("document.querySelectorAll('#media .item').length > 1"), 5000, 'unfiltered session results');
    check('clearing the session filter shows every clip', (await panel.eval("document.querySelectorAll('#media .item').length")) > 1);
    await panel.eval("document.getElementById('library-back').click(); document.getElementById('session-dismiss').click()");
    await sleep(300);
    check('the session card can be dismissed', (await panel.eval("document.getElementById('session').hidden")) && (await panel.eval("window.afterclip.invoke('state').then((s) => s.lastSession ?? null)")) === null);

    // A controller report through the real path: off does nothing, Create + R3 saves a clip, in either order.
    const clipCount = () => panel.eval("window.afterclip.invoke('state').then((s) => s.media.filter((m) => m.kind === 'clip').length)");
    const padUsb = (face, rest) => `01000000000000${'00'}${face}${rest}${'00'.repeat(54)}`;
    const padSend = (face, rest) => api.call(`/test/controller/dualsense/${padUsb(face, rest)}`, 'POST');
    const idle = ['08', '00'], create = ['08', '10'], r3 = ['08', '80'], both = ['08', '90'];
    const padCombo = async () => { await padSend(...idle); await padSend(...create); await padSend(...both); await padSend(...idle); };
    const beforePad = await clipCount();
    await padCombo();
    await sleep(2000);
    check('a controller does nothing until it is turned on', (await clipCount()) === beforePad);
    await panel.eval("document.getElementById('open-settings').click(); document.querySelector('[data-pane=\"controls\"]').click()");
    check('Create + R3 is the suggested clip button', (await panel.eval("document.getElementById('controllerClip').value")) === 'r3');
    check('only the clip is set up to begin with', (await panel.eval("['controllerRecord','controllerMic','controllerMarker'].every((id) => document.getElementById(id).value === '')")));
    await panel.eval("(() => { const s = document.getElementById('controllerEnabled'); s.click(); document.getElementById('controllerClipSeconds').value = '15'; document.getElementById('controllerClipSeconds').dispatchEvent(new Event('change')); })()");
    await waitFor(() => panel.eval("window.afterclip.invoke('state').then((s) => s.settings.controllerEnabled && s.settings.controllerClipSeconds === 15)"), 5000, 'the controller setting');
    await padCombo();
    await waitFor(async () => (await clipCount()) === beforePad + 1, 15000, 'a clip from the controller');
    check('Create + R3 saves a clip', true);
    check('the panel says which controller it found', /DualSense/.test(await panel.eval("document.getElementById('controller-seen').textContent")));
    await sleep(700);
    await padSend(...idle); await padSend(...r3); await padSend(...both); await padSend(...idle);
    await waitFor(async () => (await clipCount()) === beforePad + 2, 15000, 'a clip with R3 pressed first');
    check('the buttons can go in either order', true);
    await sleep(700);
    await padSend(...r3); await sleep(1000); await padSend(...both); await padSend(...idle);
    await sleep(2000);
    check('R3 held in a game, then Create, saves nothing', (await clipCount()) === beforePad + 2);
    await panel.eval("(() => { const clip = document.getElementById('controllerClip'); const mic = document.getElementById('controllerMic'); mic.value = 'r3'; mic.dispatchEvent(new Event('change')); return clip.value; })()");
    check('one combination can only run one action', (await panel.eval("document.getElementById('controllerClip').value")) === '');
    const micBefore = await panel.eval("window.afterclip.invoke('state').then((s) => s.settings.micMuted)");
    await waitFor(() => panel.eval("window.afterclip.invoke('state').then((s) => s.settings.controllerMic === 'r3')"), 5000, 'the mic combination');
    await padCombo();
    await waitFor(async () => (await panel.eval("window.afterclip.invoke('state').then((s) => s.settings.micMuted)")) !== micBefore, 5000, 'the mic to change');
    check('the mic action runs from a controller', true);
    await panel.eval(`window.afterclip.invoke('toggle-mic')`);
    await panel.eval(`window.afterclip.invoke('save-settings', ${JSON.stringify(base)})`);
    await panel.eval("document.getElementById('go-back').click(); document.getElementById('go-back').click(); document.getElementById('view-all').click()");
    await sleep(1500);
    await waitFor(() => panel.eval("window.afterclip.invoke('state').then((s) => s.status.buffering)"), 20000, 'capture after the controller test');

    // The game picker lists what's open, with a real window to choose. Nothing is typed.
    const pickerTitle = `Picker Test ${process.pid}`;
    const pickerWindow = spawn('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object Windows.Forms.Form; $f.Text = '${pickerTitle}'; $f.ShowDialog()`], { windowsHide: false, stdio: 'ignore' });
    try {
      // The picker fills in when it opens, and only refreshes while the panel has focus, which the new window takes.
      await waitFor(() => powershell(`@(Get-Process | Where-Object MainWindowTitle -eq '${pickerTitle}').Count`) === '1', 15000, 'the test window to open');
      await panel.eval("document.getElementById('open-settings').click(); document.querySelector('[data-pane=\"games\"]').click()");
      const pickerRow = `[...document.querySelectorAll('#game-picker .picker-row')].find((r) => r.textContent.includes(${JSON.stringify(pickerTitle)}))`;
      await waitFor(() => panel.eval(`!!${pickerRow}`), 15000, 'the open window in the picker');
      check('the game picker lists an open window', true);
      const running = await panel.eval("window.afterclip.invoke('running-apps')");
      check('the picker leaves out Afterclip and browsers', !running.some((a) => /^(afterclip|chrome|msedge|explorer)\.exe$/.test(a.exe)));
      check('the picker shows its icon', await panel.eval(`!!${pickerRow}.querySelector('canvas')`));
      check('there is no box to type a program name', await panel.eval("!document.getElementById('profile-exe')"));
      await panel.eval(`${pickerRow}.click()`);
      check('choosing it adds the game with its name', await panel.eval(`[...document.querySelectorAll('#profiles .profile')].some((c) => c.dataset.exe === 'powershell.exe' && c.textContent.includes(${JSON.stringify(pickerTitle)}))`));
      await waitFor(() => panel.eval(`!${pickerRow}`), 5000, 'the added game to leave the picker');
      check('an added game leaves the picker', true);
      await panel.eval("document.querySelector('#profiles .profile[data-exe=\"powershell.exe\"] .danger').click()");
      await waitFor(() => panel.eval(`!!${pickerRow}`), 5000, 'the removed game back in the picker');
      check('a removed game returns to the picker', true);
      await panel.eval("document.getElementById('go-back').click(); document.getElementById('go-back').click(); document.getElementById('view-all').click()");
    } finally {
      pickerWindow.kill();
    }

    // A real drag with the real mouse, onto a small test window that accepts dropped files.
    const dropResult = path.join(session.home, 'dropped.txt');
    const dropTarget = spawn('powershell', ['-NoProfile', '-STA', '-Command', `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object Windows.Forms.Form; $f.Text = 'Afterclip drop test'; $f.AllowDrop = $true; $f.TopMost = $true; $f.ShowInTaskbar = $false; $f.StartPosition = 'Manual'; $f.Left = 60; $f.Top = 60; $f.Width = 400; $f.Height = 400; $f.Add_DragEnter({ param($s,$e) $e.Effect = 'Copy' }); $f.Add_DragDrop({ param($s,$e) ($e.Data.GetData('FileDrop') -join ';') | Set-Content -LiteralPath '${dropResult}'; $s.Close() }); $t = New-Object Windows.Forms.Timer; $t.Interval = 20000; $t.Add_Tick({ $f.Close() }); $t.Start(); [void]$f.ShowDialog()`], { windowsHide: false, stdio: 'ignore' });
    await sleep(3000);
    const spot = await panel.eval("(() => { const r = document.querySelector('#media .item .item-text').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, scale: devicePixelRatio }; })()");
    const place = windowInfo(app.pid).find((w) => w.title === 'Afterclip');
    const from = { x: Math.round(place.x + spot.x * spot.scale), y: Math.round(place.y + spot.y * spot.scale) };
    powershell(`Add-Type -Name M -Namespace N -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, System.UIntPtr e); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'; [void][N.M]::SetProcessDPIAware();
[void][N.M]::SetCursorPos(${from.x}, ${from.y}); Start-Sleep -Milliseconds 300; [N.M]::mouse_event(2,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 150;
foreach ($i in 1..4) { [void][N.M]::SetCursorPos(${from.x} - $i * 8, ${from.y}); Start-Sleep -Milliseconds 60 }; Start-Sleep -Milliseconds 900;
foreach ($i in 1..10) { [void][N.M]::SetCursorPos(${from.x} + (250 - ${from.x}) * $i / 10, ${from.y} + (250 - ${from.y}) * $i / 10); Start-Sleep -Milliseconds 50 }; Start-Sleep -Milliseconds 500; [N.M]::mouse_event(4,0,0,0,[UIntPtr]::Zero)`);
    const dropped = await waitFor(() => fs.existsSync(dropResult) && fs.readFileSync(dropResult, 'utf8').trim(), 6000, 'the dropped file').catch(() => '');
    dropTarget.kill();
    check('dragging a clip drops the real file into another app', dropped.toLowerCase().endsWith('.mp4') && fs.existsSync(dropped), dropped || 'nothing dropped');
    check('dragging leaves the panel responding', (await panel.eval('1 + 1')) === 2);

    // Deleting a selection, with two clips made for it, which go to the Recycle Bin.
    await api.clip(2);
    await sleep(1200);
    await api.clip(2);
    const clipFiles = () => fs.readdirSync(path.join(output, 'Clips'));
    const listed = () => panel.eval("document.querySelectorAll('#media .item').length");
    await waitFor(async () => (await listed()) === clipFiles().length, 10000, 'the new clips in the list');
    const filesBefore = clipFiles();
    const picks = "[...document.querySelectorAll('#media .item input[type=checkbox]')]";
    const chosenFiles = await panel.eval(`(() => { const p = ${picks}.slice(0, 2); p.forEach((c) => c.click()); return window.afterclip.invoke('state').then((s) => s.media.slice(0, 2).map((m) => m.name)); })()`);
    check('the selection offers Delete', await panel.eval("!document.getElementById('selection').hidden && !document.getElementById('delete-selected').hidden"));
    await panel.eval("document.getElementById('delete-selected').click()");
    check('deleting several asks first, with the count', (await panel.eval("document.getElementById('delete-selected').textContent")) === 'Delete 2?' && clipFiles().length === filesBefore.length);
    await panel.eval("document.getElementById('delete-selected').click()");
    await waitFor(() => clipFiles().length === filesBefore.length - 2, 10000, 'the clips to be deleted');
    check('a second click deletes exactly the selected clips', chosenFiles.every((f) => !clipFiles().includes(f)));
    await waitFor(async () => (await panel.eval("document.getElementById('selection').hidden")) && (await listed()) === clipFiles().length, 5000, 'the selection to clear');
    check('the list updates and the selection clears', true);
    check('it confirms in the panel', /Recycle Bin/.test(await panel.eval('document.body.innerText')));
    await panel.eval("document.querySelector('#banner .banner-action').click()");
    await waitFor(() => chosenFiles.every((f) => clipFiles().includes(f)), 10000, 'the deleted clips to come back')
      .catch(async (e) => { throw new Error(`${e.message}; the panel said: ${await panel.eval("document.getElementById('banner').textContent")}; back: ${chosenFiles.filter((f) => clipFiles().includes(f)).length} of ${chosenFiles.length}`); });
    check('Undo puts deleted clips back from the Recycle Bin', true);
    await waitFor(async () => (await listed()) === clipFiles().length, 5000, 'the restored clips in the list');
    await panel.eval(`${picks}[0].click()`);
    const oneBefore = clipFiles().length;
    await panel.eval("document.getElementById('delete-selected').click()");
    await waitFor(() => clipFiles().length === oneBefore - 1, 10000, 'one clip to be deleted');
    check('one selected clip deletes straight away, like its menu item', true);
    await api.clip(2);
    await waitFor(async () => (await listed()) === clipFiles().length && clipFiles().length === oneBefore, 10000, 'a replacement clip');

    // The Delete key deletes the selection, and right-clicking a clip opens its menu, whose Delete can be undone.
    await panel.eval(`${picks}[0].click()`);
    await panel.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))");
    await waitFor(() => clipFiles().length === oneBefore - 1, 10000, 'the Delete key to delete');
    check('the Delete key deletes the selected clip', true);
    await waitFor(async () => (await listed()) === clipFiles().length, 5000, 'the list after the Delete key');
    await panel.eval("document.querySelector('#media .item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))");
    const rightMenu = await panel.eval("[...document.querySelectorAll('.menu button')].map((b) => b.textContent).join()");
    check('right-clicking a clip opens its menu', /Rename/.test(rightMenu) && /Delete/.test(rightMenu), rightMenu);
    const beforeMenuDelete = clipFiles();
    await panel.eval("[...document.querySelectorAll('.menu button')].find((b) => b.textContent === 'Delete').click()");
    await waitFor(() => clipFiles().length === beforeMenuDelete.length - 1, 10000, 'the menu Delete');
    const menuDeleted = beforeMenuDelete.find((f) => !clipFiles().includes(f));
    await waitFor(() => panel.eval("!!document.querySelector('#banner .banner-action')"), 5000, 'the Undo button');
    await panel.eval("document.querySelector('#banner .banner-action').click()");
    await waitFor(() => clipFiles().includes(menuDeleted), 10000, 'the clip to come back');
    check('Undo after the menu Delete puts the clip back', true);
    await api.clip(2);
    await waitFor(async () => (await listed()) === clipFiles().length && clipFiles().length === oneBefore, 10000, 'the list to settle');

    // Favourites, renaming, search, sort and the game filter, through the real panel.
    const items = () => panel.eval("[...document.querySelectorAll('#media .item-title')].map((t) => t.textContent)");
    await panel.eval("document.querySelector('#media .star').click()");
    await waitFor(() => panel.eval("document.querySelectorAll('#media .star.on').length === 1"), 5000, 'favourite star');
    check('a clip can be starred', true);
    await panel.eval("document.getElementById('library-favourites').click()");
    await waitFor(() => panel.eval("document.querySelectorAll('#media .item').length === 1"), 5000, 'the favourites filter');
    check('the favourites filter shows only starred clips', (await panel.eval("document.querySelectorAll('#media .item').length")) === 1);
    await panel.eval(`(() => { document.querySelector('#media .more').click(); [...document.querySelectorAll('.menu button')].find((b) => b.textContent === 'Rename').click(); })()`);
    await waitFor(() => panel.eval("!!document.querySelector('.rename-field')"), 3000, 'rename field');
    await panel.eval(`(() => { const i = document.querySelector('.rename-field'); i.value = 'Best: moment?'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await waitFor(async () => (await items()).includes('Best moment'), 5000, 'renamed clip');
    check('renaming changes the file and cleans the name', fs.existsSync(path.join(output, 'Clips', 'Best moment.mp4')));
    check('a renamed clip stays a favourite', (await panel.eval("document.querySelectorAll('#media .star.on').length")) === 1);
    check('a renamed clip remembers its game', /Desktop/.test(await panel.eval("document.querySelector('#media .item-sub').textContent")));
    await panel.eval("document.getElementById('library-favourites').click()");
    const search = (text) => panel.eval(`$('library-search').value = ${JSON.stringify(text)}; loadMedia(0)`);
    await search('best mom');
    check('search finds a clip by name', (await items()).length === 1);
    await search('zzzz');
    check('search says when nothing matches', !(await items()).length && !(await panel.eval("document.getElementById('empty').hidden")));
    await search('');
    const gameChoices = await panel.eval("[...document.getElementById('library-game').options].map((o) => o.value)");
    check('the game filter lists games with clips', gameChoices.includes('') && gameChoices.includes('Desktop'), gameChoices.join());
    await panel.eval("$('library-sort').value = 'largest'; loadMedia(0)");
    const bySize = await panel.eval("[...document.querySelectorAll('#media .item-sub')].map((t) => parseInt(t.textContent.split('·').pop()))");
    check('sorting by largest orders by size', bySize.every((v, i) => i === 0 || v <= bySize[i - 1]), bySize.join());
    await panel.eval("$('library-sort').value = 'newest'; loadMedia(0)");

    // A share-ready copy, reported when it's done.
    const shareFile = await panel.eval("window.afterclip.invoke('state').then((s) => s.media.find((m) => m.size > 1000000).file)");
    const shared = await panel.eval(`window.afterclip.invoke('share-clip', ${JSON.stringify({ file: shareFile, action: 'compress' })})`);
    check('a compressed copy is smaller, beside the original', fs.statSync(shared).size < fs.statSync(shareFile).size && /_small\.mp4$/.test(shared), `${(fs.statSync(shared).size / 1e6).toFixed(2)} MB`);
    await waitFor(() => panel.eval("/MB copy is ready/.test(document.getElementById('banner').textContent)"), 5000, 'the compressed copy banner');
    check('the panel says how big the copy is', true);

    // The storage limit removes the oldest, never favourites.
    const namesBefore = await panel.eval("window.afterclip.invoke('state').then((s) => s.media.map((m) => m.name))");
    const favourite = await panel.eval("window.afterclip.invoke('state').then((s) => s.media.find((m) => m.favourite).name)");
    await panel.eval(`window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, storageLimitGb: 0.000001 }))`);
    await waitFor(async () => (await panel.eval("window.afterclip.invoke('state').then((s) => s.media.length)")) === 1, 15000, 'old clips removed').catch(() => undefined);
    const after = await panel.eval("window.afterclip.invoke('state').then((s) => s.media.map((m) => m.name))");
    check('the storage limit removes old clips but keeps favourites', after.length === 1 && after[0] === favourite && namesBefore.length > 1, `${namesBefore.length} to ${after.length}`);
    await panel.eval(`window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, storageLimitGb: 0 }))`);
    await waitFor(() => panel.eval("window.afterclip.invoke('state').then((s) => s.status.buffering)"), 20000, 'capture after limit test');
    await sleep(1000);
    await api.clip(10);

    await panel.eval("document.getElementById('library-back').click()");
    check('Back returns to the capture card', await panel.eval("getComputedStyle(document.getElementById('capture-card')).display !== 'none'"));

    await panel.eval("document.getElementById('open-settings').click()");
    await waitFor(() => panel.eval("document.querySelectorAll('#audio-list select option').length > 0"), 8000, 'audio devices');
    const counts = await panel.eval(`window.afterclip.invoke('audio-choices').then((c) => ({ outputs: c.outputs.length, inputs: c.inputs.length, apps: c.apps.length, discord: c.apps.some((a) => /discord/i.test(a.id)) }))`);
    check('lists output devices', counts.outputs > 0, `${counts.outputs}`);
    check('lists input devices', counts.inputs > 0, `${counts.inputs}`);
    check('lists running apps', counts.apps > 0, `${counts.apps} apps, Discord running: ${counts.discord}`);

    // A separate track for the desktop source, and an app source if there's one to add.
    await panel.eval(`(() => {
      document.querySelector('[data-add="app"]').click();
      const toggles = [...document.querySelectorAll('#audio-list .audio-row')][0].querySelectorAll('input[type=checkbox]');
      toggles[1].click();
    })()`);
    const rows = await panel.eval("document.querySelectorAll('#audio-list .audio-row').length");
    check('can add an app source', rows === 2, `${rows} sources`);
    const added = await panel.eval(`(() => { const r = document.querySelectorAll('#audio-list .audio-row')[1]; const c = r.querySelectorAll('input[type=checkbox]'); return { mix: c[0].checked, own: c[1].checked }; })()`);
    check('a new app defaults to its own track, out of the main mix', added.mix === false && added.own === true);
    await panel.shot('3-panel-settings-audio');
    check('there is no Save button', await panel.eval("!document.getElementById('save-settings')"));
    await waitFor(() => panel.eval("document.getElementById('save-note').textContent.includes('restarted')"), 10000, 'settings saved by themselves');
    const onDisk = JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8'));
    check('changes save without pressing anything', onDisk.audioSources.length === 2);
    await waitFor(async () => { const s = await api.status(); return s.state === 'ready' && s.buffering; }, 30000, 'capture back after save');
    check('saving audio restarts capture', true);
    await sleep(6000);
    const multi = await api.clip(0);
    const tracks = audioTracks(multi.file);
    check('clips contain the main mix and separate tracks', tracks === 3, `${tracks} audio tracks`);
    const failed = fs.readFileSync(path.join(session.home, 'engine', 'engine.log'), 'utf8').match(/Could not create audio source.*/g);
    check('every audio source started', !failed, failed?.join('; ') ?? '');

    // Mic mute: the source marked in the test's settings, through the panel's button.
    const engineLogNow = () => fs.readFileSync(path.join(session.home, 'engine', 'engine.log'), 'utf8');
    await panel.eval("document.getElementById('mic').click()");
    await waitFor(async () => (await api.status()).micMuted, 5000, 'mic muted');
    check('mic button mutes the marked source', /Mic mute on on 1 source/.test(engineLogNow()));
    check('mic button shows it is muted', await waitFor(() => panel.eval("document.getElementById('mic').classList.contains('muted')"), 3000, 'mic button state'));
    const micRes = await (await api.call('/mic/toggle', 'POST')).json();
    check('the Stream Deck route unmutes', micRes.micMuted === false && /Mic mute off on 1 source/.test(engineLogNow()));
    // Clean Mic, volume, meters, stats and markers, through the real panel.
    await panel.eval("document.getElementById('clean-mic').click()");
    await waitFor(async () => (await api.status()).cleanMic, 5000, 'clean mic on');
    check('Clean Mic turns on its filters', /Clean Mic on on 2 filter/.test(engineLogNow()));
    await (await api.call('/mic/clean', 'POST')).json();
    check('Clean Mic turns off from the Stream Deck route', /Clean Mic off on 2 filter/.test(engineLogNow()));
    const logLength = engineLogNow().length;
    await panel.eval(`(() => { const s = document.querySelector('#audio-list .volume'); s.value = 150; s.dispatchEvent(new Event('input')); })()`);
    check('volume slider shows its value', (await panel.eval("document.querySelector('#audio-list .volume-value').textContent")) === '150%');
    await sleep(1500);
    check('volume saves without restarting capture', JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8')).audioSources[0].volume === 1.5 && (await api.status()).buffering);
    check('volume change does not restart the engine', !/Replay Buffer': stopping/.test(engineLogNow().slice(logLength)));
    const levels = await panel.eval(`window.afterclip.invoke('set-meters', true).then(() => new Promise((r) => setTimeout(r, 500))).then(() => window.afterclip.invoke('levels'))`);
    check('meters report every source', Array.isArray(levels) && levels.length >= 2, JSON.stringify(levels));
    await panel.eval("window.afterclip.invoke('set-meters', false)");
    const stats = await panel.eval("window.afterclip.invoke('stats')");
    check('performance stats are live', stats.fps > 0 && stats.encoderTotal > 0 && stats.diskFreeMb > 0, JSON.stringify(stats));
    const noMarker = await api.call('/marker', 'POST');
    check('a marker needs a recording', noMarker.status === 500);

    check('run as administrator setting exists, off by default', await panel.eval("document.getElementById('runAsAdmin').checked === false"));

    // Quality presets, worked out from the real monitor, on the real encoder.
    const mode = await panel.eval("window.afterclip.invoke('display-info')");
    const value = (id) => `document.getElementById('${id}').value`;
    const pick = async (q) => panel.eval(`(() => { const s = document.getElementById('quality'); s.value = '${q}'; s.dispatchEvent(new Event('change')); return { res: ${value('resolution')}, fr: ${value('frameRate')}, kbps: +${value('bitrateKbps')}, preset: ${value('encoderPreset')}, mp: ${value('multipass')} }; })()`);
    const low = await pick('low');
    check('Low quality preset', low.res === '720' && low.fr === '60' && low.kbps === 8000 && low.preset === 'p1', JSON.stringify(low));
    const medium = await pick('medium');
    check('Medium quality preset', medium.res === '1080' && medium.fr === '60' && medium.kbps === 20000, JSON.stringify(medium));
    const high = await pick('high');
    check('High quality preset', high.res === 'native' && high.kbps === 40000 && high.mp === 'false', JSON.stringify(high));
    const frameOptions = await panel.eval(`[...document.getElementById('frameRate').options].map((o) => o.value).join()`);
    check('frame rates are 60, 120 and native', frameOptions.startsWith('60,120,native'), frameOptions);
    await panel.eval(`(() => { const s = document.getElementById('codec'); s.value = 'h264'; s.dispatchEvent(new Event('change')); })()`);
    check('changing a field makes the profile Custom', (await panel.eval(value('quality'))) === 'custom');
    const full = await pick('full');
    check('Full quality preset uses the monitor at its limits', full.res === 'native' && full.fr === 'native' && full.kbps === 150000 && full.preset === 'p5' && full.mp === 'true', JSON.stringify(full));
    check('settings are grouped into six sections', (await panel.eval("[...document.querySelectorAll('.nav-item')].map((b) => b.dataset.pane).join()")) === 'general,video,audio,controls,games,clips');
    await panel.eval("document.getElementById('crumb-root').click()");
    await panel.shot('3a-settings-groups');
    for (const pane of ['video', 'controls', 'clips']) {
      await panel.eval(`document.querySelector('.nav-item[data-pane=${pane}]').click()`);
      await panel.shot(`3a-settings-${pane}`);
      if (pane === 'video') {
        await panel.eval("document.getElementById('replayRamMb').scrollIntoView({ block: 'center' })");
        await panel.shot('3a-settings-video-memory');
      }
      await panel.eval("document.getElementById('crumb-root').click()");
    }
    check('every setting section opens', await panel.eval(`(() => { for (const b of document.querySelectorAll('.nav-item')) { b.click(); if (document.querySelector('.pane:not([hidden])')?.dataset.pane !== b.dataset.pane) return false; } document.getElementById('go-back').click(); return true; })()`));
    // A control that grows to fill its row squeezes the setting's name and description into a narrow column.
    const squeezed = await panel.eval(`(() => { const out = []; for (const b of document.querySelectorAll('.nav-item')) { b.click(); for (const row of document.querySelectorAll('.pane:not([hidden]) .setting')) { const text = row.querySelector(':scope > .setting-text'); const width = row.getBoundingClientRect().width; if (text && width > 0 && text.getBoundingClientRect().width < width * 0.4) out.push(b.dataset.pane + ': ' + text.querySelector('.setting-name')?.textContent); } } document.getElementById('go-back').click(); return out; })()`);
    check('no setting is squeezed beside its control', squeezed.length === 0, squeezed.join('; '));
    await panel.shot('3b-panel-quality-full');
    await panel.eval("(() => { const b = document.getElementById('bufferMinutes'); b.value = '0.5'; b.dispatchEvent(new Event('change')); })()");
    await waitFor(async () => (await api.status()).state !== 'ready', 8000, 'restart to begin').catch(() => undefined);
    await waitFor(async () => { const s = await api.status(); return s.state === 'ready' && s.buffering; }, 30000, 'capture back on Full');
    await sleep(8000);
    const best = await api.clip(0);
    const bestInfo = spawnSync(ffmpeg, ['-hide_banner', '-i', best.file], { encoding: 'utf8' }).stderr;
    check('Full quality clip is at the monitor resolution', bestInfo.includes(`${mode.width}x${mode.height}`), `${best.actualSeconds.toFixed(1)}s`);
    const engineLog = fs.readFileSync(path.join(session.home, 'engine', 'engine.log'), 'utf8');
    check('Full quality runs the higher encoder settings', /preset:\s+p5/.test(engineLog) && /bitrate:\s+150000/.test(engineLog) && /multipass:\s+qres/.test(engineLog));

    // The exact clicks that froze the app: the panel's Open editor button, then a clip's Edit menu item.
    await api.call('/test/panel-hold/off', 'POST');
    await panel.eval("document.getElementById('go-back').click(); document.getElementById('open-editor').click()");
    editor = await Page.open(/editor\.html/);
    check('Open editor button works without freezing', true);
    await waitFor(() => panel.eval("!document.getElementById('home').hidden"), 5000, 'home view');
    await waitFor(() => panel.eval("document.querySelectorAll('#media .more').length >= 2"), 10000, 'clips in list');
    await panel.eval("window.afterclip.invoke('open-editor', [media.find((m) => m.kind !== 'screenshot').file])");
    await waitFor(() => editor.eval("document.querySelectorAll('.segment').length === 1"), 10000, 'clip sent to the editor');
    check('a clip sent to the editor opens in it', true);
    check('the app still answers after opening the editor', (await api.status()).buffering);
    await waitFor(() => editor.eval("document.querySelectorAll('.lib-item').length >= 2"), 10000, 'editor library');
    const editorWin = await waitFor(() => windowInfo(app.pid).find((w) => /Editor/.test(w.title)), 12000, 'editor window');
    check('editor window opens, not blank', editorWin.whitePct < 10, `${editorWin.whitePct}% white`);
    await sleep(2000);
    check('panel hides when it loses focus', !windowInfo(app.pid).some((w) => w.title === 'Afterclip'));

    await waitFor(() => editor.eval("document.getElementById('video').readyState >= 2"), 10000, 'video to load');
    check('editor can load the video', true);
    // Controls inherit full width, so a dropdown inside a label can run under the next one, or a box out of its panel.
    const overlaps = await editor.eval(`(() => {
      const out = [];
      const inside = (a, b) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5;
      const search = document.getElementById('editor-search');
      if (!inside(search.getBoundingClientRect(), search.closest('aside').getBoundingClientRect())) out.push('search box sticks out of the clip list');
      const labels = [...document.querySelectorAll('.trim-options > label')].filter((l) => l.offsetParent);
      for (const label of labels) for (const control of label.querySelectorAll('select, input')) if (!inside(control.getBoundingClientRect(), label.getBoundingClientRect())) out.push(label.textContent.trim() + ' control sticks out of its label');
      for (let i = 1; i < labels.length; i++) { const a = labels[i - 1].getBoundingClientRect(), b = labels[i].getBoundingClientRect(); if (a.top === b.top && a.right > b.left + 0.5) out.push(labels[i - 1].textContent.trim() + ' runs under ' + labels[i].textContent.trim()); }
      return out;
    })()`);
    check('editor controls stay in their own space', overlaps.length === 0, overlaps.join('; '));
    const moved = await editor.eval(`(async () => { const v = document.getElementById('video'); const before = v.currentTime; v.muted = true; await v.play(); await new Promise((r) => setTimeout(r, 1200)); v.pause(); return v.currentTime - before; })()`);
    check('editor preview actually plays', moved > 0.5, `${moved.toFixed(2)}s advanced`);

    // Trim by dragging the real handle with real mouse events through the debugger.
    const box = await editor.eval(`(() => { const t = document.getElementById('trim').getBoundingClientRect(); const h = document.getElementById('handle-end').getBoundingClientRect(); return { left: t.left, width: t.width, x: h.left + h.width / 2, y: h.top + h.height / 2 }; })()`);
    const dur = await editor.eval('document.getElementById("video").duration');
    // 5 seconds in, or less on a short clip: how much the Full quality clip holds depends on how fast capture came back.
    const target = Math.min(5, dur * 0.7);
    const toX = box.left + box.width * (target / dur);
    for (const [type, x, buttons] of [['mouseMoved', box.x, 0], ['mousePressed', box.x, 1], ['mouseMoved', (box.x + toX) / 2, 1], ['mouseMoved', toX, 1], ['mouseReleased', toX, 0]]) {
      await editor.send('Input.dispatchMouseEvent', { type, x, y: box.y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: type.startsWith('mouseM') ? 0 : 1 });
    }
    const label = await editor.eval("document.querySelector('.segment-foot span').textContent");
    const [, minutes, seconds] = /^(\d+):([\d.]+)/.exec(label) || [];
    check('dragging the end handle trims', Math.abs(minutes * 60 + +seconds - target) < 0.3, `${label} for ${target.toFixed(1)}s of ${dur.toFixed(1)}s`);
    await editor.shot('4-editor-trim');

    const clips = path.join(output, 'Clips');
    const before = new Set(fs.readdirSync(clips));
    const newFile = () => fs.readdirSync(clips).find((f) => !before.has(f));
    await editor.eval("document.getElementById('export').click()");
    const edited = await waitFor(() => { const f = newFile(); return f && /Saved/.test(fs.existsSync(path.join(clips, f)) ? 'Saved' : '') && f; }, 15000, 'trimmed file');
    await waitFor(() => editor.eval("!document.getElementById('export').disabled"), 15000, 'export to finish');
    const trimmedLength = lengthOf(path.join(clips, edited));
    check('trim saves a new file', /^Edit_/.test(edited) && Math.abs(trimmedLength - target) < 1, `${edited} ${trimmedLength.toFixed(2)}s`);
    check('trim keeps its separate tracks', audioTracks(path.join(clips, edited)) === 3 || audioTracks(path.join(clips, edited)) === audioTracks(multi.file));

    before.add(edited);
    // Add the same clip again, which also proves a merge of two ranges.
    await editor.eval("document.querySelectorAll('.lib-item')[0].click()");
    await waitFor(() => editor.eval("document.querySelectorAll('.segment').length === 2"), 8000, 'second segment');
    await sleep(500);
    await editor.shot('5-editor-merge');
    await editor.eval("document.getElementById('export').click()");
    const merged = await waitFor(() => newFile(), 15000, 'merged file');
    await waitFor(() => editor.eval("document.getElementById('export').textContent !== 'Saving'"), 20000, 'merge to finish');
    const message = await editor.eval("document.getElementById('message').textContent");
    const mergedLength = lengthOf(path.join(clips, merged));
    check('merge saves a longer video', /^Merged_/.test(merged) && mergedLength > trimmedLength, `${merged} ${mergedLength.toFixed(2)}s (${message})`);
    const decode = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-i', path.join(clips, merged), '-f', 'null', '-'], { encoding: 'utf8' });
    check('merged video decodes cleanly', decode.status === 0 && !decode.stderr.trim(), decode.stderr.trim().slice(0, 160));

    // Track volumes: the desktop source's own track turned off in a saved copy.
    await waitFor(() => editor.eval("document.querySelectorAll('.mixer-track').length === 3"), 8000, 'mixer tracks');
    check('the editor offers a volume for each track', true);
    before.add(merged);
    await editor.eval(`(() => { const s = document.querySelectorAll('.mixer-track input')[2]; s.value = 0; s.dispatchEvent(new Event('input')); })()`);
    check('the mixer shows a track as off', (await editor.eval("document.querySelectorAll('.mixer-track output')[2].textContent")) === 'Off');
    await editor.eval("document.getElementById('export').click()");
    const remixed = await waitFor(() => newFile(), 20000, 'mixed file');
    await waitFor(() => editor.eval("document.getElementById('export').textContent !== 'Saving'"), 20000, 'mix to finish');
    check('turning a track off removes it from the saved video', audioTracks(path.join(clips, remixed)) === 2, `${audioTracks(path.join(clips, remixed))} tracks`);

    const bad = await editor.eval(`window.afterclip.invoke('export-edit', { segments: [{ file: 'C:\\\\Windows\\\\notepad.exe', start: 0, end: -1 }] }).then(() => 'allowed', (e) => e.message)`);
    check('editor refuses files outside your clips', /Not a Afterclip file/.test(bad), bad);
    const asset = await editor.eval(`fetch(window.afterclip.videoUrl('C:\\\\Windows\\\\win.ini')).then((r) => r.status, () => 'blocked')`);
    check('video access is limited to your clips', asset !== 200, `${asset}`);

    // The editor took focus above, so the panel has hidden and would be freed part way through these checks.
    await api.call('/test/panel-hold/on', 'POST');
    await api.call('/test/open/panel', 'POST');
    panel.close();
    panel = await Page.open(PANEL_URL);

    // Screenshots, through the real engine: the colour card is a known green, so wrong colours or a bad frame show.
    await panel.eval("document.getElementById('screenshot').click()");
    const shotsFolder = path.join(output, 'Screenshots');
    const shotName = await waitFor(() => fs.existsSync(shotsFolder) && fs.readdirSync(shotsFolder).find((n) => n.endsWith('.png')), 10000, 'the screenshot');
    const shotFile = path.join(shotsFolder, shotName);
    const shotInfo = spawnSync(ffmpeg, ['-hide_banner', '-i', shotFile], { encoding: 'utf8', windowsHide: true }).stderr;
    check('a screenshot is a PNG at the capture size', /png/.test(shotInfo) && shotInfo.includes(`${mode.width}x${mode.height}`), /Video:.*/.exec(shotInfo)?.[0]);
    const shotPixel = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-i', shotFile, '-vf', 'scale=1:1:flags=area', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', windowsHide: true }).stdout;
    // The card is 0xff2a8c3f in ABGR, which is 3f8c2a.
    check('a screenshot has the true colours', Math.abs(shotPixel[0] - 0x3f) < 6 && Math.abs(shotPixel[1] - 0x8c) < 6 && Math.abs(shotPixel[2] - 0x2a) < 6, [...shotPixel].join());
    check('the frame is not left behind in staging', !fs.readdirSync(path.join(output, '.staging')).some((n) => n.endsWith('.nv12')));
    check('the screenshot route saves one too', /\.png$/.test((await (await api.call('/screenshot', 'POST')).json()).file ?? ''));
    await panel.eval("document.querySelector('.tab[data-kind=screenshot]').click()");
    // The tab loads its page in the background, so wait until the rows really are screenshots, which open rather than play.
    const firstRowIs = (verb) => `(document.querySelector('#media .item .thumb')?.getAttribute('aria-label') ?? '').startsWith('${verb} ') && !!document.querySelector('#media .item img').getAttribute('src')`;
    await waitFor(() => panel.eval(firstRowIs('Open')), 10000, 'the screenshot in its tab');
    check('screenshots have their own tab, with thumbnails', true);
    check('a screenshot shows no video length', await panel.eval("document.querySelector('#media .item .length').hidden"));
    await panel.eval("document.querySelector('#media .item .more').click()");
    const shotMenu = await panel.eval("[...document.querySelectorAll('.menu button')].map((b) => b.textContent).join()");
    check('a screenshot has no video actions', shotMenu === 'Rename,Tags,Show in folder,Delete', shotMenu);
    await panel.eval("document.body.click(); document.querySelector('.tab[data-kind=clip]').click()");
    await waitFor(() => panel.eval(firstRowIs('Play')), 10000, 'the clips tab again');

    // A vertical copy, chosen from Edit and share.
    const beforeVertical = new Set(fs.readdirSync(clips));
    await panel.eval("document.querySelector('#media .item .more').click()");
    const clipMenu = await panel.eval("[...document.querySelectorAll('.menu button')].map((b) => b.textContent).join()");
    check('share actions are grouped in Edit and share', /Edit and share/.test(clipMenu) && !/Compress|vertical|Discord/.test(clipMenu), clipMenu);
    await panel.eval("[...document.querySelectorAll('.menu button')].find((b) => b.textContent === 'Edit and share').click()");
    const sharePage = await Page.open(/share\.html/);
    await waitFor(() => sharePage.eval("!document.getElementById('share-tools').hidden"), 15000, 'the share window');
    await sharePage.eval("document.getElementById('share-vertical').click()");
    const verticalName = await waitFor(() => fs.readdirSync(clips).find((n) => !beforeVertical.has(n) && /_vertical\.mp4$/.test(n)), 30000, 'the vertical copy');
    await waitFor(() => sharePage.eval("document.getElementById('share-note').textContent.startsWith('Saved ')"), 30000, 'the vertical copy to finish');
    sharePage.close();
    const verticalInfo = spawnSync(ffmpeg, ['-hide_banner', '-i', path.join(clips, verticalName)], { encoding: 'utf8', windowsHide: true }).stderr;
    const verticalSize = /(\d{3,4})x(\d{3,4})/.exec(verticalInfo);
    check('a vertical copy is 9:16',Math.abs(verticalSize[1] / verticalSize[2] - 9 / 16) < 0.01 && +verticalSize[2] === Math.min(mode.height, 1920), /Video:.*/.exec(verticalInfo)?.[0]);

    // Send to Discord, against a pretend Discord on this PC, since a test must not post anywhere real.
    const uploads = [];
    let discordAnswer = 204;
    const discordServer = http.createServer((req, res) => {
      const parts = [];
      req.on('data', (d) => parts.push(d));
      req.on('end', () => {
        const body = Buffer.concat(parts);
        uploads.push({ channel: req.url.split('/')[3], type: req.headers['content-type'], size: body.length, name: /filename="?([^"\r\n]+)/.exec(body.subarray(0, 1000).toString('latin1'))?.[1], field: /name="([^"]+)"/.exec(body.subarray(0, 1000).toString('latin1'))?.[1], fileType: /Content-Type: ([^\r\n]+)/.exec(body.subarray(0, 1000).toString('latin1'))?.[1] });
        res.statusCode = discordAnswer;
        res.end();
      });
    });
    await new Promise((resolve) => discordServer.listen(0, '127.0.0.1', resolve));
    const discordFile = fs.readdirSync(clips).map((n) => path.join(clips, n)).find((f) => f.endsWith('.mp4'));
    const sendToDiscord = (file) => panel.eval(`window.afterclip.invoke('share-clip', ${JSON.stringify({ file, action: 'discord' })}).then(() => 'sent', (e) => e.message)`);
    check('Send to Discord asks for a webhook first', /Add your Discord webhook/.test(await sendToDiscord(discordFile)));
    await panel.eval("document.getElementById('open-settings').click(); document.querySelector('[data-pane=clips]').click(); document.getElementById('add-webhook').click()");
    await panel.eval("(() => { const f = document.querySelector('#webhook-list input[type=password]'); f.value = 'https://example.com/not-discord'; f.dispatchEvent(new Event('input')); })()");
    check('the panel says when a webhook looks wrong', await panel.eval("!document.querySelector('#webhook-list .warn').hidden"));
    await waitFor(() => JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8')).discordWebhooks?.[0]?.url === 'https://example.com/not-discord', 5000, 'the wrong webhook to save');
    check('a webhook that is not Discord gets nothing', /Add your Discord webhook/.test(await sendToDiscord(discordFile)) && uploads.length === 0);
    const webhook = `http://127.0.0.1:${discordServer.address().port}/api/webhooks/1/secret-token`;
    await panel.eval(`(() => { const f = document.querySelector('#webhook-list input[type=password]'); f.value = ${JSON.stringify(webhook)}; f.dispatchEvent(new Event('input')); })()`);
    await waitFor(() => JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8')).discordWebhooks?.[0]?.url === webhook, 5000, 'the webhook to save');
    await panel.eval("document.getElementById('evenAudio').click()");
    await waitFor(() => JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8')).evenAudio === false, 5000, 'audio leveling to turn off');
    check('Send to Discord posts the clip', (await sendToDiscord(discordFile)) === 'sent' && uploads.at(-1)?.name === path.basename(discordFile), JSON.stringify(uploads.at(-1)));
    check('it posts the way Discord expects', uploads.at(-1).field === 'files[0]' && /multipart\/form-data/.test(uploads.at(-1).type) && uploads.at(-1).fileType === 'video/mp4', JSON.stringify(uploads.at(-1)));
    check('a screenshot posts as an image', (await sendToDiscord(shotFile)) === 'sent' && uploads.at(-1).fileType === 'image/png', JSON.stringify(uploads.at(-1)));
    const bigClip = path.join(clips, 'Big clip.mp4');
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=15', '-f', 'lavfi', '-i', 'sine=f=440:d=15', '-c:v', 'libx264', '-b:v', '12M', '-c:a', 'aac', bigClip], { windowsHide: true });
    check('the big test clip is over the limit', fs.statSync(bigClip).size > 10 * 1024 * 1024, `${Math.round(fs.statSync(bigClip).size / 1e6)} MB`);
    const beforeBig = fs.readdirSync(clips).sort().join();
    const sentBig = await sendToDiscord(bigClip);
    check('a clip over the limit goes as a smaller copy', sentBig === 'sent' && uploads.at(-1).size <= 10.5 * 1024 * 1024 && /_10MB\.mp4$/.test(uploads.at(-1).name), `${sentBig} ${JSON.stringify(uploads.at(-1))}`);
    check('that smaller copy is not kept', fs.readdirSync(clips).sort().join() === beforeBig);
    await panel.eval("document.getElementById('add-webhook').click()");
    const secondHook = webhook.replace('/1/', '/2/');
    await panel.eval(`(() => { const f = document.querySelectorAll('#webhook-list input[type=password]')[1]; f.value = ${JSON.stringify(secondHook)}; f.dispatchEvent(new Event('input')); })()`);
    await waitFor(() => JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8')).discordWebhooks?.[1]?.url === secondHook, 5000, 'the second channel to save');
    const share = (payload) => panel.eval(`window.afterclip.invoke('share-clip', ${JSON.stringify({ file: bigClip, ...payload })})`);
    const trim = await share({ action: 'trim', start: 2, end: 5 });
    check('a quick trim saves a separate file', /_trim\.mp4$/.test(trim) && fs.existsSync(trim) && fs.existsSync(bigClip));
    await share({ action: 'discord', start: 2, end: 5, webhook: 1 });
    check('a trimmed clip goes to the selected Discord channel', uploads.at(-1)?.channel === '2' && /\.mp4$/.test(uploads.at(-1)?.name));
    discordAnswer = 404;
    const noWebhook = await sendToDiscord(discordFile);
    check('a deleted webhook gets a clear message', /doesn't recognise this webhook/.test(noWebhook), noWebhook);
    discordServer.closeAllConnections();
    await new Promise((resolve) => discordServer.close(resolve));
    const offline = await sendToDiscord(discordFile);
    check('a failed upload never shows the secret address', /Couldn't reach Discord/.test(offline) && !offline.includes('secret-token'), offline);
    check('the secret address stays out of the log', !fs.existsSync(path.join(session.home, 'ui.log')) || !fs.readFileSync(path.join(session.home, 'ui.log'), 'utf8').includes('secret-token'));
    // Diagnostics: one zip of the logs and settings, with the webhook and the Windows user folder left out.
    check('General has a Save diagnostics button', await panel.eval("!!document.querySelector('[data-pane=general] #save-diagnostics')"));
    const diagnosticsZip = path.join(session.home, 'diagnostics.zip');
    const savedTo = await panel.eval(`window.afterclip.invoke('save-diagnostics', ${JSON.stringify(diagnosticsZip)})`);
    const unpacked = path.join(session.home, 'diagnostics');
    fs.mkdirSync(unpacked);
    // Windows' own tar, since another one first on the PATH, such as Git's, reads "C:" as a network host.
    execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', diagnosticsZip, '-C', unpacked], { windowsHide: true });
    const inZip = fs.readdirSync(unpacked).sort();
    check('diagnostics hold the logs, settings and version', savedTo === diagnosticsZip && ['about.txt', 'engine.log', 'settings.json'].every((n) => inZip.includes(n)) && !inZip.includes('api-token.txt'), inZip.join());
    const zipped = inZip.map((n) => fs.readFileSync(path.join(unpacked, n), 'utf8')).join('\n');
    const profile = process.env.USERPROFILE.toLowerCase();
    check('diagnostics leave out the webhook and the user folder', !zipped.includes('secret-token') && !zipped.toLowerCase().includes(profile) && !zipped.toLowerCase().includes(profile.replaceAll('\\', '\\\\')) && zipped.includes('%USERPROFILE%'));
    check('diagnostics say which version this is', /^Afterclip \d+\.\d+\.\d+/.test(fs.readFileSync(path.join(unpacked, 'about.txt'), 'utf8')));
    await panel.eval("document.querySelector('.tab[data-kind=clip]').click()");

    // Cleaning up by age: an old clip goes, a new one stays, and so does an old favourite.
    const longAgo = new Date(Date.now() - 45 * 86400000);
    const oldClip = path.join(clips, 'Old clip.mp4');
    const oldFavourite = path.join(clips, 'Old favourite.mp4');
    fs.copyFileSync(discordFile, oldClip);
    fs.copyFileSync(discordFile, oldFavourite);
    fs.utimesSync(oldClip, longAgo, longAgo);
    fs.utimesSync(oldFavourite, longAgo, longAgo);
    await panel.eval(`window.afterclip.invoke('set-favourite', { file: ${JSON.stringify(oldFavourite)}, on: true })`);
    await panel.eval("(() => { const s = document.getElementById('deleteAfterDays'); s.value = '30'; s.dispatchEvent(new Event('change')); })()");
    await waitFor(() => !fs.existsSync(oldClip), 15000, 'the old clip to be cleaned up');
    check('a clip older than the setting goes to the Recycle Bin', true);
    check('an old favourite is kept', fs.existsSync(oldFavourite));
    check('a new clip is kept', fs.existsSync(discordFile));
    await panel.eval("(() => { const s = document.getElementById('deleteAfterDays'); s.value = '0'; s.dispatchEvent(new Event('change')); })()");
    // Saved before the reload below, which would otherwise drop the save still waiting to go out.
    await waitFor(() => JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8')).deleteAfterDays === 0, 5000, 'clean-up to turn off');
    await panel.eval("document.getElementById('go-back').click(); document.getElementById('go-back').click()");

    // Back to the starting 720p, because the colour card at Full quality barely reaches a recording, which then never stops.
    await panel.eval("window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, quality: 'custom', resolution: 'custom', frameRate: 'custom', width: 1280, height: 720, fps: 30, bitrateKbps: 6000, encoderPreset: 'p3', multipass: false }))");
    await panel.send('Page.reload');
    await waitFor(() => panel.eval("document.readyState === 'complete' && !!settings && settings.width === 1280"), 15000, 'the panel to reload at 720p');
    await waitFor(async () => { const s = await api.status(); return s.state === 'ready' && s.buffering; }, 30000, 'capture at 720p');
    await sleep(10000);
    const canvas = { width: 1280, height: 720 };

    // Every message the panel shows, because one can replace another before a check reads it.
    await panel.eval("(() => { window.seenBanners = []; const real = window.showBanner; window.showBanner = (text, tone) => { window.seenBanners.push(text); real(text, tone); }; })()");
    const sawBanner = (pattern) => panel.eval(`window.seenBanners.some((t) => ${pattern}.test(t))`);
    const savedSettings = () => JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8'));
    const capturing = () => waitFor(async () => { const s = await api.status(); return s.state === 'ready' && s.buffering; }, 30000, 'capture to run again');
    const openPane = (pane) => panel.eval(`(() => { if (document.getElementById('settings').hidden) document.getElementById('open-settings').click(); document.getElementById('crumb-root').click(); document.querySelector('.nav-item[data-pane=${pane}]').click(); })()`);
    const choose = (id, value) => panel.eval(`(() => { const s = document.getElementById('${id}'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`);

    // Keep recording after you save: the clip waits, then holds those seconds too.
    await openPane('video');
    await choose('clipAfterSeconds', '3');
    await waitFor(() => savedSettings().clipAfterSeconds === 3, 5000, 'the wait to save');
    const pressedAt = Date.now();
    const pending = api.clip(5);
    await waitFor(() => sawBanner('/Saving in 3 seconds/'), 2500, 'the waiting message');
    check('the panel says the clip is waiting', true);
    const waited = await pending;
    check('a clip waits before saving, when asked to', Date.now() - pressedAt >= 3000, `${Date.now() - pressedAt} ms`);
    check('the clip holds the extra seconds too', waited.requestedSeconds === 8 && waited.actualSeconds >= 7.5, JSON.stringify(waited));
    await choose('clipAfterSeconds', '0');
    await waitFor(() => savedSettings().clipAfterSeconds === 0, 5000, 'the wait to turn off');

    // Push to talk: the mute-key source is silent until the key is held. The key is pretended, never pressed.
    await openPane('audio');
    check('the talk key starts as a mouse side button', (await panel.eval("document.getElementById('pushToTalkKey').value")) === 'Mouse 4');
    await panel.eval("(() => { const f = document.getElementById('pushToTalkKey'); f.focus(); f.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', bubbles: true })); })()");
    await waitFor(() => savedSettings().pushToTalkKey === 'V', 5000, 'a key as the talk key');
    check('a single key can be the talk key', (await panel.eval("document.getElementById('pushToTalkKey').value")) === 'V');
    await panel.eval("(() => { const f = document.getElementById('pushToTalkKey'); f.focus(); f.dispatchEvent(new MouseEvent('mousedown', { button: 4, bubbles: true })); })()");
    await waitFor(() => savedSettings().pushToTalkKey === 'Mouse5', 5000, 'a mouse button as the talk key');
    check('a mouse side button can be the talk key', (await panel.eval("document.getElementById('pushToTalkKey').value")) === 'Mouse 5');
    await api.call('/test/talk/off', 'POST');
    let logFrom = engineLogNow().length;
    await panel.eval("document.getElementById('pushToTalk').click()");
    await waitFor(() => /Mic mute on on 1 source/.test(engineLogNow().slice(logFrom)), 5000, 'push to talk to silence the mic');
    check('push to talk silences the mic until the key is held', (await api.status()).pushToTalk);
    logFrom = engineLogNow().length;
    await api.call('/test/talk/on', 'POST');
    await waitFor(() => /Mic mute off on 1 source/.test(engineLogNow().slice(logFrom)), 3000, 'the mic to open');
    check('holding the talk key lets the mic through', (await api.status()).talking);
    logFrom = engineLogNow().length;
    await api.call('/test/talk/off', 'POST');
    await waitFor(() => /Mic mute on on 1 source/.test(engineLogNow().slice(logFrom)), 3000, 'the mic to close');
    check('letting go silences it again', !(await api.status()).talking);
    logFrom = engineLogNow().length;
    await panel.eval("document.getElementById('pushToTalk').click()");
    await waitFor(() => /Mic mute off on 1 source/.test(engineLogNow().slice(logFrom)), 5000, 'push to talk to turn off');
    check('turning push to talk off lets the mic through', !savedSettings().pushToTalk);

    // The Stream Deck + mic dial's route, with the open Audio settings following it.
    const volumeBefore = (await api.status()).micVolume;
    const turned = await (await api.call('/mic/volume/-10', 'POST')).json();
    check('the dial route turns the mic down and saves it', turned.micVolume === volumeBefore - 10 && Math.round(savedSettings().audioSources[0].volume * 100) === volumeBefore - 10, `${volumeBefore} to ${turned.micVolume}`);
    await waitFor(() => panel.eval(`document.querySelector('#audio-list .volume-value').textContent === '${volumeBefore - 10}%'`), 3000, 'the slider to follow');
    check('the volume slider follows the dial', true);
    await api.call('/mic/volume/10', 'POST');

    // A folder for each game, with copies made beside the original, and the folder gone once it's empty.
    await openPane('clips');
    await panel.eval("document.getElementById('gameFolders').click()");
    await waitFor(() => savedSettings().gameFolders === true, 5000, 'game folders on');
    await api.call('/test/game/pretend.exe', 'POST');
    const inFolder = await api.clip(2);
    await api.call('/test/game/', 'POST');
    const gameFolder = path.join(clips, 'pretend');
    check('a clip goes in its game\'s folder', path.dirname(inFolder.file) === gameFolder, inFolder.file);
    await panel.eval("document.getElementById('go-back').click(); document.getElementById('go-back').click()");
    await waitFor(() => panel.eval(`document.querySelector('#media .item-sub')?.title.startsWith(${JSON.stringify(path.basename(inFolder.file))})`), 5000, 'the clip in the list');
    check('clips in game folders are listed', true);

    // Tags, typed into the clip's menu, then found by the filter and by search.
    await panel.eval(`(() => { document.querySelector('#media .more').click(); [...document.querySelectorAll('.menu button')].find((b) => b.textContent === 'Tags').click(); })()`);
    await waitFor(() => panel.eval("!!document.querySelector('.rename-field')"), 3000, 'the tags field');
    await panel.eval(`(() => { const i = document.querySelector('.rename-field'); i.value = 'Funny, #clutch, funny'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await waitFor(() => panel.eval("/#Funny #clutch$/.test(document.querySelector('#media .item-sub').textContent)"), 5000, 'the tags on the clip');
    check('tags show on the clip, tidied', true);
    check('tags are kept with the library', JSON.stringify(JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'library.json'), 'utf8')).tags[path.basename(inFolder.file)]) === '["Funny","clutch"]');
    await panel.eval("document.getElementById('view-all').click()");
    await waitFor(() => panel.eval("Array.from($('library-tag').options).some(option => option.value === 'clutch')"), 5000, 'the tag options');
    check('the tag filter lists the tags', (await panel.eval("[...document.getElementById('library-tag').options].map((o) => o.value).join()")) === ',clutch,Funny');
    await choose('library-tag', 'clutch');
    await waitFor(() => panel.eval("document.querySelectorAll('#media .item').length === 1"), 5000, 'the filtered tag');
    check('the tag filter shows only tagged clips', (await panel.eval("document.querySelectorAll('#media .item').length")) === 1);
    await choose('library-tag', '');
    await search('#funny');
    check('search finds a clip by its tag', (await items()).length === 1);
    await search('');

    // Hovering over a video scrubs through it.
    const strip = await panel.eval(`window.afterclip.invoke('preview-strip', ${JSON.stringify(inFolder.file)})`);
    check('a preview strip is made for a clip', /^data:image\/jpeg;base64,/.test(strip?.url) && strip.frames === 10);
    check('the preview strip is a picture that loads', await panel.eval(`new Promise((done) => { const i = new Image(); i.onload = () => done(i.naturalWidth === 1600); i.onerror = () => done(false); i.src = ${JSON.stringify(strip?.url)}; })`));
    await panel.eval("(() => { const t = [...document.querySelectorAll('#media .thumb')].find((b) => b.dataset.file.includes('pretend')); const r = t.getBoundingClientRect(); t.dispatchEvent(new MouseEvent('mouseenter')); t.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left + r.width * 0.75, clientY: r.top + 5 })); })()");
    await waitFor(() => panel.eval("!!document.querySelector('#media .thumb .scrub')?.style.backgroundImage.includes('data:image/jpeg')"), 5000, 'the scrub preview');
    const scrubbed = await panel.eval("parseFloat(document.querySelector('#media .thumb .scrub').style.backgroundPositionX)");
    check('hovering three quarters along shows the eighth of ten frames', Math.abs(scrubbed - (7 / 9) * 100) < 0.1, String(scrubbed));
    await panel.eval("document.querySelector('#media .thumb .scrub').parentElement.dispatchEvent(new MouseEvent('mouseleave'))");
    check('the preview goes when the mouse leaves', await panel.eval("!document.querySelector('#media .thumb .scrub')"));
    check('a screenshot has no preview strip', (await panel.eval(`window.afterclip.invoke('preview-strip', ${JSON.stringify(shotFile)})`)) === null);

    const besideCopy = await panel.eval(`window.afterclip.invoke('share-clip', ${JSON.stringify({ file: inFolder.file, action: 'vertical' })})`);
    check('a copy is made beside the original, in its game folder', path.dirname(besideCopy) === gameFolder, besideCopy);
    for (const file of [inFolder.file, besideCopy]) await panel.eval(`window.afterclip.invoke('trash', ${JSON.stringify(file)})`);
    check('an empty game folder is removed', !fs.existsSync(gameFolder));
    await panel.eval("document.getElementById('library-back').click()");
    await openPane('clips');
    await panel.eval("document.getElementById('gameFolders').click()");
    await waitFor(() => savedSettings().gameFolders === false, 5000, 'game folders off');

    // Low disk space, pretended: a warning, then a recording stopped safely before the drive fills.
    await api.call('/test/free-space/5000000000', 'POST');
    await waitFor(() => sawBanner('/only 5 GB free/'), 8000, 'the low space warning');
    check('low disk space warns you', true);
    await api.toggleRecord();
    await waitFor(async () => (await api.status()).recording, 10000, 'a recording');
    await api.call('/test/free-space/1000000000', 'POST');
    await waitFor(async () => !(await api.status()).recording, 20000, 'the recording to stop');
    check('a recording stops when the drive is nearly full', true);
    await waitFor(() => sawBanner('/Recording stopped and saved/'), 5000, 'the reason');
    check('it says why the recording stopped', (await panel.eval("window.seenBanners.filter((t) => /only 5 GB free/.test(t)).length")) === 1);
    await api.call('/test/free-space/none', 'POST');

    // Only buffering during games: it waits with no game, starts with one, and Record still works.
    await openPane('video');
    await panel.eval("document.getElementById('bufferOnlyInGames').click()");
    await waitFor(async () => (await api.status()).waitingForGame, 20000, 'the buffer to wait for a game');
    check('with no game open, the buffer stops and waits', !(await api.status()).buffering);
    await panel.eval("document.getElementById('go-back').click(); document.getElementById('go-back').click()");
    check('the panel says it is waiting for a game', /Waiting for a game/.test(await panel.eval("document.getElementById('capture-title').textContent")) && !(await panel.eval("document.getElementById('record').disabled")));
    const refusedClip = await api.call('/clip/5', 'POST');
    check('saving while waiting says why', refusedClip.status === 500 && /only buffers while a game is open/.test((await refusedClip.json()).error));
    await api.call('/test/game/pretend.exe', 'POST');
    await waitFor(async () => { const s = await api.status(); return s.buffering && !s.waitingForGame; }, 30000, 'the buffer to start with the game');
    check('the buffer starts when a game opens', true);
    await api.call('/test/game/', 'POST');
    await waitFor(async () => (await api.status()).waitingForGame, 20000, 'the buffer to stop after the game');
    check('it stops again after the game closes', true);
    await api.toggleRecord();
    await waitFor(async () => (await api.status()).recording, 30000, 'a recording with no game');
    check('Record still works with no game open', true);
    await api.toggleRecord();
    await waitFor(async () => !(await api.status()).recording, 10000, 'that recording to stop');
    await openPane('video');
    await panel.eval("document.getElementById('bufferOnlyInGames').click()");
    await waitFor(() => savedSettings().bufferOnlyInGames === false, 5000, 'the setting to turn off');
    await capturing();
    check('turning it off starts the buffer again', !(await api.status()).waitingForGame);

    // Export and import: the webhook never leaves, and stays when settings come in.
    const exported = path.join(session.home, 'exported.json');
    check('settings export to a file', (await panel.eval(`window.afterclip.invoke('export-settings', ${JSON.stringify(exported)})`)) === exported);
    const exportedSettings = JSON.parse(fs.readFileSync(exported, 'utf8'));
    check('the export leaves out the Discord webhook', !('discordWebhook' in exportedSettings) && !('discordWebhooks' in exportedSettings) && exportedSettings.presets.length > 0 && !fs.readFileSync(exported, 'utf8').includes('secret-token'));
    fs.writeFileSync(exported, JSON.stringify({ ...exportedSettings, clipAfterSeconds: 5, deleteAfterDays: 365 }));
    check('importing loads the file', (await panel.eval(`window.afterclip.invoke('import-settings', ${JSON.stringify(exported)})`)) === true);
    check('imported settings apply, and the webhook stays', savedSettings().clipAfterSeconds === 5 && savedSettings().deleteAfterDays === 365 && savedSettings().discordWebhooks?.[0]?.url === webhook, JSON.stringify({ clip: savedSettings().clipAfterSeconds, days: savedSettings().deleteAfterDays, hook: savedSettings().discordWebhooks?.[0]?.url === webhook, onlyGames: savedSettings().bufferOnlyInGames, fileOnlyGames: exportedSettings.bufferOnlyInGames }));
    const notSettings = path.join(session.home, 'not-settings.json');
    fs.writeFileSync(notSettings, '{"hello": 1}');
    check('a file that is not settings is refused', /isn't an Afterclip settings file/.test(await panel.eval(`window.afterclip.invoke('import-settings', ${JSON.stringify(notSettings)}).then(() => 'loaded', (e) => e.message)`)));
    fs.writeFileSync(exported, JSON.stringify(exportedSettings));
    await panel.eval(`window.afterclip.invoke('import-settings', ${JSON.stringify(exported)})`);
    // Back to what was exported, which an earlier step may have left at something other than the defaults.
    const putBack = savedSettings();
    check('importing again puts them back', putBack.clipAfterSeconds === exportedSettings.clipAfterSeconds && putBack.deleteAfterDays === exportedSettings.deleteAfterDays, JSON.stringify({ clip: putBack.clipAfterSeconds, days: putBack.deleteAfterDays, exportedClip: exportedSettings.clipAfterSeconds, exportedDays: exportedSettings.deleteAfterDays }));
    check('General has the export and import buttons', await panel.eval("!!document.querySelector('[data-pane=general] #export-settings') && !!document.querySelector('[data-pane=general] #import-settings')"));

    // The webcam, as a colour card in its corner: in clips, and on top in a vertical copy.
    const webcamOn = { cameraEnabled: true, cameraDevice: 'test', cameraCorner: 'bottom-right', cameraSize: 25 };
    check('webcams can be listed', Array.isArray(await panel.eval("window.afterclip.invoke('camera-choices')")));
    await panel.eval(`window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, ...${JSON.stringify(webcamOn)} }))`);
    await waitFor(async () => (await api.status()).state !== 'ready', 8000, 'the webcam restart').catch(() => undefined);
    await capturing();
    await sleep(5000);
    const withCam = await api.clip(2);
    const camWidth = Math.floor(Math.floor(canvas.width * 25 / 100) / 2) * 2;
    const camHeight = Math.floor(Math.floor(camWidth * 9 / 16) / 2) * 2;
    const margin = Math.floor(Math.floor(canvas.height / 40) / 2) * 2;
    const at = (file, x, y) => spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-i', file, '-vf', `crop=8:8:${Math.round(x)}:${Math.round(y)},scale=1:1:flags=area`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer', windowsHide: true }).stdout;
    // The test camera is 0xffd03cf0 in ABGR, which is f03cd0. The rest is the green card.
    const isCam = (p) => Math.abs(p[0] - 0xf0) < 12 && Math.abs(p[1] - 0x3c) < 12 && Math.abs(p[2] - 0xd0) < 12;
    const isCard = (p) => Math.abs(p[0] - 0x3f) < 12 && Math.abs(p[1] - 0x8c) < 12 && Math.abs(p[2] - 0x2a) < 12;
    const camPixel = at(withCam.file, canvas.width - margin - camWidth / 2, canvas.height - margin - camHeight / 2);
    check('the webcam is in its corner', isCam(camPixel), [...camPixel].join());
    check('the rest of the picture is the game', isCard(at(withCam.file, canvas.width / 2, canvas.height / 2)));
    check('where the webcam sits is remembered for the clip', !!JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'library.json'), 'utf8')).cameras?.[path.basename(withCam.file)]);
    const faceCam = await panel.eval(`window.afterclip.invoke('share-clip', ${JSON.stringify({ file: withCam.file, action: 'vertical' })})`);
    const faceSize = /(\d{3,4})x(\d{3,4})/.exec(spawnSync(ffmpeg, ['-hide_banner', '-i', faceCam], { encoding: 'utf8', windowsHide: true }).stderr);
    // The copy is encoded again at a lower bitrate, so its colours are only roughly the same.
    const magenta = (p) => p[0] > 180 && p[1] < 100 && p[2] > 160;
    const green = (p) => p[1] > 100 && p[1] > p[0] + 40 && p[1] > p[2] + 40;
    const top = at(faceCam, faceSize[1] / 2, 40);
    const below = at(faceCam, faceSize[1] / 2, faceSize[2] * 0.75);
    check('a vertical copy puts the webcam on top', magenta(top), [...top].join());
    check('and the game below it', green(below), [...below].join());
    // The Show Your Webcam key's route switches it off and on straight away, without restarting capture.
    const camLog = engineLogNow().length;
    const switchedOff = await (await api.call('/camera/toggle', 'POST')).json();
    check('the webcam key switches it off without restarting capture', switchedOff.cameraOn === false && /Webcam off/.test(engineLogNow().slice(camLog)) && !/Replay Buffer': stopping/.test(engineLogNow().slice(camLog)) && (await api.status()).buffering);
    await waitFor(() => panel.eval("document.getElementById('cameraEnabled').checked === false"), 3000, 'the panel to follow the webcam key');
    check('the panel follows the webcam key', !savedSettings().cameraEnabled);
    // As below: the 2s clip can start up to a second earlier, at the keyframe before.
    await sleep(4500);
    const camCorner = [canvas.width - margin - camWidth / 2, canvas.height - margin - camHeight / 2];
    const noCam = await api.clip(2);
    check('with the webcam off, the corner is the game', isCard(at(noCam.file, ...camCorner)), [...at(noCam.file, ...camCorner)].join());
    check('and no webcam place is remembered for that clip', !JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'library.json'), 'utf8')).cameras?.[path.basename(noCam.file)]);
    await api.call('/camera/toggle', 'POST');
    await sleep(4500); // a 2s clip can start a second earlier, at the keyframe before
    const camBack = await api.clip(2);
    check('switching it on again brings the webcam back', isCam(at(camBack.file, ...camCorner)) && (await api.status()).cameraOn, [...at(camBack.file, ...camCorner)].join());
    await api.call('/camera/toggle', 'POST');
    await waitFor(() => panel.eval("document.getElementById('cameraEnabled').checked === false"), 3000, 'the webcam off for the rest');

    // Hold to Talk needs Push to talk on, and the other last-clip keys.
    const talkOff = await api.call('/talk/on', 'POST');
    check('Hold to Talk says when Push to talk is off', talkOff.status === 500 && /Push to talk/.test((await talkOff.json()).error));
    const starred = await (await api.call('/last-clip/star', 'POST')).json();
    check('Star Last Clip stars the newest clip', starred.favourite === true && starred.file === camBack.file);
    check('and pressing again takes the star off', (await (await api.call('/last-clip/star', 'POST')).json()).favourite === false);
    const tallLast = await (await api.call('/last-clip/vertical', 'POST')).json();
    check('Vertical Copy of Last Clip makes a copy of the newest clip', tallLast.file === camBack.file.replace(/\.mp4$/, '_vertical.mp4'), JSON.stringify(tallLast));

    // A quick second press saves one longer clip in place of the first.
    await panel.eval("window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, extendOnDoublePress: true }))");
    const firstPress = await api.clip(2);
    await panel.eval(`window.afterclip.invoke('set-tags', { file: ${JSON.stringify(firstPress.file)}, tags: ['pressed'] })`);
    await sleep(2000);
    const secondPress = await api.clip(2);
    await waitFor(() => !fs.existsSync(firstPress.file), 5000, 'the shorter clip to go').catch(() => undefined);
    check('a quick second press reaches back to the first', secondPress.actualSeconds >= 4.5, `${secondPress.actualSeconds.toFixed(2)}s`);
    check('and the shorter clip goes to the Recycle Bin', !fs.existsSync(firstPress.file) && fs.existsSync(secondPress.file));
    const longerTags = await panel.eval(`window.afterclip.invoke('state').then((s) => s.media.find((m) => m.file === ${JSON.stringify(secondPress.file)})?.tags)`);
    check('the longer clip keeps the shorter one\'s tags', JSON.stringify(longerTags) === '["pressed"]', JSON.stringify(longerTags));
    await sleep(11000);
    const laterPress = await api.clip(2);
    check('a press after 10 seconds is its own clip', laterPress.actualSeconds < 3.5 && fs.existsSync(secondPress.file), `${laterPress.actualSeconds.toFixed(2)}s`);
    await panel.eval("window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, extendOnDoublePress: false }))");


    // Vertical mode: a 9:16 picture, with the webcam across the top and the game below it, or filling it all.
    const sizeOf = (file) => /(\d{3,4})x(\d{3,4})/.exec(spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8', windowsHide: true }).stderr).slice(1).map(Number);
    await panel.eval("window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, verticalMode: true, cameraEnabled: true, cameraDevice: 'test' }))");
    await waitFor(async () => (await api.status()).state !== 'ready', 8000, 'the vertical restart').catch(() => undefined);
    await capturing();
    await sleep(4000);
    const tall = await api.clip(2);
    const [tallWidth, tallHeight] = sizeOf(tall.file);
    check('vertical mode saves 9:16 clips at the same height', tallWidth === 404 && tallHeight === 720, `${tallWidth}x${tallHeight}`);
    check('the webcam goes across the top', isCam(at(tall.file, 200, 40)), [...at(tall.file, 200, 40)].join());
    check('and the game fills the rest', isCard(at(tall.file, 200, 500)), [...at(tall.file, 200, 500)].join());
    const tallShot = (await (await api.call('/screenshot', 'POST')).json()).file;
    check('screenshots are vertical too', sizeOf(tallShot).join('x') === '404x720', sizeOf(tallShot).join('x'));
    await api.call('/camera/toggle', 'POST');
    // A 2s clip starts at the keyframe before, up to a second earlier, so it must all come after the change.
    await sleep(4500);
    const noCamTall = await api.clip(2);
    check('with the webcam off, the game fills the whole picture, without a restart', isCard(at(noCamTall.file, 200, 40)) && (await api.status()).buffering, [...at(noCamTall.file, 200, 40)].join());
    const alreadyTall = await panel.eval(`window.afterclip.invoke('share-clip', ${JSON.stringify({ file: noCamTall.file, action: 'vertical' })}).then(() => 'made', (e) => e.message)`);
    check('a vertical clip needs no vertical copy', /already vertical/.test(alreadyTall), alreadyTall);
    await panel.eval("window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, verticalMode: false }))");
    await waitFor(async () => (await api.status()).state !== 'ready', 8000, 'the wide restart').catch(() => undefined);
    await capturing();
    await sleep(3000);
    check('turning it off goes back to the wide picture', sizeOf((await api.clip(2)).file).join('x') === '1280x720');

    // The Stream Deck keys for the last clip, on a clip big enough to compress.

    const now = new Date();
    fs.utimesSync(bigClip, now, now);
    const compressedLast = await (await api.call('/last-clip/compress', 'POST')).json();
    check('the Compress Last Clip route compresses the newest clip', /Big clip_small\.mp4$/.test(compressedLast.file ?? ''), JSON.stringify(compressedLast));
    const sentLast = await api.call('/last-clip/discord', 'POST');
    const sentError = (await sentLast.json()).error ?? '';
    check('the Send Last Clip route tries Discord, without the secret', sentLast.status === 500 && /Couldn't reach Discord/.test(sentError) && !sentError.includes('secret-token'), sentError);

    // The form saved over above, so the page starts again from what's saved.
    await panel.send('Page.reload');
    await waitFor(() => panel.eval("document.readyState === 'complete' && !!settings && settings.cameraEnabled === false"), 15000, 'the panel to reload');
    await panel.eval("document.getElementById('go-back').click()");


    // The updater, against a pretend release on this PC. The test copy stops short of running the installer.
    // Normal builds only accept updates over HTTPS, so this needs the build described in the README.
    if (process.env.AFTERCLIP_TEST_UPDATER) {
      const updateDir = path.join(session.home, 'update');
      fs.mkdirSync(updateDir);
      const fakeInstaller = path.join(updateDir, 'fake.exe');
      fs.writeFileSync(fakeInstaller, 'not a real installer');
      let signature = 'bm90IGEgcmVhbCBzaWduYXR1cmU=';
      const updateServer = http.createServer((req, res) => {
        if (req.url === '/latest.json') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ version: '9.9.9', notes: 'test', pub_date: new Date().toISOString(), platforms: { 'windows-x86_64': { signature, url: `http://127.0.0.1:${UPDATE_PORT}/fake.exe` } } }));
        } else {
          res.end(fs.readFileSync(fakeInstaller));
        }
      });
      await new Promise((resolve) => updateServer.listen(UPDATE_PORT, '127.0.0.1', resolve));
      const updateState = () => panel.eval("window.afterclip.invoke('state').then((s) => s.update)");
      await panel.eval("window.afterclip.invoke('check-update')");
      await waitFor(async () => ['failed', 'ready'].includes((await updateState()).status), 20000, 'the bad update');
      const refused = await updateState();
      check('an update with a bad signature is refused', refused.status === 'failed', JSON.stringify(refused));
      const keyFile = path.join(os.homedir(), '.afterclip', 'updater.key');
      if (fs.existsSync(keyFile)) {
        execFileSync('cmd', ['/c', 'npx', 'tauri', 'signer', 'sign', '-f', keyFile, '-p', '', fakeInstaller], { cwd: path.join(__dirname, '..', '..'), stdio: 'ignore', windowsHide: true });
        signature = fs.readFileSync(`${fakeInstaller}.sig`, 'utf8').trim();
        await panel.eval("window.afterclip.invoke('check-update')");
        await waitFor(async () => (await updateState()).status === 'ready', 20000, 'the signed update');
        check('a correctly signed update downloads and is offered', await panel.eval("!document.getElementById('update-card').hidden && /9\\.9\\.9/.test(document.getElementById('update-text').textContent)"));
        await panel.eval("document.getElementById('update-skip').click()");
        await waitFor(async () => (await updateState()).status === 'idle', 5000, 'skip');
        check('skipping remembers the version', JSON.parse(fs.readFileSync(path.join(session.home, 'userData', 'settings.json'), 'utf8')).skippedUpdate === '9.9.9');
        check('skipping hides the offer', await panel.eval("document.getElementById('update-card').hidden"));
        await panel.eval("window.afterclip.invoke('check-update')");
        await waitFor(async () => (await updateState()).status === 'ready', 20000, 'the update again');
        check('checking by hand still offers a skipped version', true);
        await panel.eval("document.getElementById('update-now').click()");
        await waitFor(async () => (await updateState()).status === 'installing', 5000, 'install');
        check('Update now starts the install', true);
      } else {
        console.log('  no signing key here, so the signed update path was skipped');
      }
      updateServer.close();
    }

    await api.call('/test/panel-hold/off', 'POST');
    await panel.eval("document.getElementById('open-editor').click()");
    panel.close(); panel = null;    console.log('  waiting for the hidden panel to free its memory');
    await sleep(23000);
    const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    check('hidden panel is destroyed after 20s', !targets.some((t) => PANEL_URL.test(t.url)));

    // The routes behind the Stream Deck keys. Last, because they open windows the checks above expect closed.
    const clipsFolder = path.join(output, 'Clips');
    const lastClip = fs.readdirSync(clipsFolder).map((f) => path.join(clipsFolder, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    const keyRoute = async (route) => (await api.call(route, 'POST')).json();
    const clipboardBefore = powershell('Get-Clipboard -Raw');
    check('the Copy Last Clip route finds the newest clip', (await keyRoute('/last-clip/copy')).file === lastClip);
    const pasted = powershell('(Get-Clipboard -Format FileDropList).FullName');
    if (clipboardBefore) execFileSync('powershell', ['-NoProfile', '-Command', '$input | Set-Clipboard'], { input: clipboardBefore, windowsHide: true });
    check('Copy Last Clip puts it on the clipboard', pasted.toLowerCase() === lastClip.toLowerCase(), pasted);
    check('the Open Clips Folder route finds the folder', (await keyRoute('/open/clips')).folder.toLowerCase() === clipsFolder.toLowerCase());
    await api.call('/open/panel', 'POST');
    await waitFor(async () => (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).some((t) => PANEL_URL.test(t.url)), 15000, 'the panel from its route');
    check('the Open Afterclip route opens the panel', true);
    check('the Edit Last Clip route finds the newest clip', (await keyRoute('/last-clip/edit')).file === lastClip);
    editor?.close();
    editor = await Page.open(/editor.html/);
    await waitFor(() => editor.eval("document.querySelectorAll('.segment').length >= 1"), 10000, 'the last clip in the editor');
    check('it opens in the editor', true);

    // A crash in the browser behind the windows, as an overlay hook can cause. The windows must come back.
    editor.close(); editor = null;
    const browserPids = () => powershell(`@(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -match '${path.basename(session.home)}' -and $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.ProcessId }) -join ' '`);
    const killed = browserPids();
    check('the browser to crash is found', /^\d+$/.test(killed), killed);
    powershell(`Stop-Process -Id ${killed} -Force`);
    const pagesOpen = async () => (await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).catch(() => [])).map((t) => t.url);
    await waitFor(() => fs.existsSync(path.join(session.home, 'ui.log')) && /browser stopped/.test(fs.readFileSync(path.join(session.home, 'ui.log'), 'utf8')), 10000, 'the crash to be noticed');
    check('a browser crash is noticed', true);
    await sleep(2000);
    await api.call('/test/open/panel', 'POST');
    await waitFor(async () => (await pagesOpen()).some((u) => PANEL_URL.test(u)), 20000, 'the panel after a browser crash');
    panel = await Page.open(PANEL_URL);
    await waitFor(() => panel.eval("document.readyState === 'complete' && !!document.getElementById('open-settings')"), 15000, 'the panel page');
    check('the panel opens again after a browser crash', browserPids() !== killed && (await panel.eval('1 + 1')) === 2);
    // A fresh browser sometimes crashes again seconds later. The panel was open, so it must come back by itself.
    const stops = () => (fs.readFileSync(path.join(session.home, 'ui.log'), 'utf8').match(/panel's browser stopped/g) ?? []).length;
    const stoppedBefore = stops();
    const again = browserPids();
    panel.close();
    powershell(`Stop-Process -Id ${again} -Force`);
    await waitFor(() => stops() > stoppedBefore, 10000, 'the second crash to be noticed');
    await waitFor(async () => browserPids() && browserPids() !== again && (await pagesOpen()).some((u) => PANEL_URL.test(u)), 20000, 'the panel to come back by itself');
    panel = await Page.open(PANEL_URL);
    await waitFor(() => panel.eval("document.readyState === 'complete' && !!document.getElementById('open-settings')"), 15000, 'the panel page after the second crash');
    check('the panel comes back by itself after a second crash soon after', (await panel.eval('1 + 1')) === 2);
    check('capture keeps running through a browser crash', (await api.status()).buffering);
    await api.call('/test/open/editor', 'POST');
    await waitFor(async () => (await pagesOpen()).some((u) => /editor\.html/.test(u)), 20000, 'the editor after a browser crash');
    check('the editor opens again after a browser crash', true);

    // A Stream Deck on another PC: off by default, then reachable on the network only with the key. Last,
    // because a new key changes the one the checks above use.
    // The editor has focus, so the panel is held open and opened again, or it would close part way through.
    await api.call('/test/panel-hold/on', 'POST');
    await api.call('/test/open/panel', 'POST');
    panel.close();
    panel = await Page.open(PANEL_URL);
    await waitFor(() => panel.eval("document.readyState === 'complete' && !!window.afterclip"), 15000, 'the panel for the Stream Deck checks');
    const remoteState = () => panel.eval("window.afterclip.invoke('state').then((s) => s.remote)");
    check('a Stream Deck on another PC is off by default', (await remoteState()).on === false && !(await remoteState()).address);
    await panel.eval("window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, remoteStreamDeck: true, remotePort: 4569 }))");
    const remoteOn = await waitFor(async () => { const r = await remoteState(); return r.address && r; }, 8000, 'the remote address');
    const farUrl = new URL(remoteOn.address);
    check('Settings shows the address, with this PC\'s network address, the port and the key', farUrl.port === '4569' && farUrl.searchParams.get('k') === session.token && !['127.0.0.1', 'localhost'].includes(farUrl.hostname), `${farUrl.hostname}:${farUrl.port}`);
    const shortcutFields = `document.getElementById('shortcut-url').value === ${JSON.stringify(farUrl.origin)} && document.getElementById('shortcut-header').value === ${JSON.stringify(`Bearer ${session.token}`)}`;
    check('Settings shows iPhone Shortcuts the address and the key as a header', await waitFor(() => panel.eval(`refresh().then(() => ${shortcutFields})`), 8000, 'the iPhone Shortcuts fields').catch(() => false));
    // With a time limit, so a connection nobody answers fails the check instead of stopping the suite.
    const askFar = (host, key) => fetch(`http://${host}:4569/status`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(5000) }).then((r) => r.status, (e) => e.cause?.code ?? e.name ?? e.message);
    check('another PC can reach Afterclip with the key', (await askFar(farUrl.hostname, session.token)) === 200);
    const guessStarted = Date.now();
    const guessed = await askFar(farUrl.hostname, 'not-the-key');
    check('a wrong key is refused, slowly', guessed === 401 && Date.now() - guessStarted >= 350, `${guessed} after ${Date.now() - guessStarted} ms`);
    check('no key at all is refused', (await askFar(farUrl.hostname, null)) === 401);
    check('a Stream Deck on this PC still works on the usual port', (await api.status()).buffering);
    check('the Controls settings have the Stream Deck card', await panel.eval("!!document.querySelector('[data-pane=controls] #remoteStreamDeck') && !!document.querySelector('[data-pane=controls] #new-remote-key')"));
    const renewed = await panel.eval("window.afterclip.invoke('new-api-key')");
    const newKey = new URL(renewed.address).searchParams.get('k');
    check('a new key replaces the old one', newKey !== session.token && fs.readFileSync(session.tokenFile, 'utf8').trim() === newKey);
    check('the old key stops working', (await askFar(farUrl.hostname, session.token)) === 401);
    check('the new key works', (await askFar(farUrl.hostname, newKey)) === 200);
    await panel.eval("window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, remoteStreamDeck: false }))");
    await waitFor(async () => (await askFar(farUrl.hostname, newKey)) !== 200, 8000, 'the network to be closed');
    check('turning it off closes it to other PCs', (await askFar(farUrl.hostname, newKey)) !== 200);
    await panel.eval("window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, remoteStreamDeck: true }))");
    await waitFor(async () => (await askFar(farUrl.hostname, newKey)) === 200, 8000, 'the network to open again');
    check('turning it on again reuses the same port', true);
    await panel.eval("window.afterclip.invoke('state').then((s) => window.afterclip.invoke('save-settings', { ...s.settings, remoteStreamDeck: false }))");
    const localAgain = await fetch(`${'http://127.0.0.1:4567'}/status`, { headers: { Authorization: `Bearer ${newKey}` } }).then((r) => r.status, () => 'refused');
    check('this PC still reaches it, with the new key', localAgain === 200, String(localAgain));

  } catch (e) {
    const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json()).then((l) => l.map((t) => t.url).join(', ')).catch((err) => err.message);
    const uiLog = path.join(session.home, 'ui.log');
    const logged = fs.existsSync(uiLog) ? fs.readFileSync(uiLog, 'utf8').trim() : 'nothing logged';
    const browsers = powershell(`@(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -match '${path.basename(session.home)}' }).Count`);
    check('no exceptions', false, `${e.message} | pages: ${pages} | windows: ${JSON.stringify(windowInfo(app.pid))} | webview processes: ${browsers} | ui.log: ${logged}`);
  } finally {
    panel?.close();
    editor?.close();
    await session.stop();
  }
  finish();
}

main();
