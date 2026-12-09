const api = window.afterclip;
const $ = (id) => document.getElementById(id);
let state;
let recipeNames = '';
let initialized = false;
let archiveFolder;
let previousArchive;
let captureBaseline = null;
let latestReport = null;
let previousReport = null;
let folderMoves = [];
// What the page last drew, so the once-a-second check only redraws when something changed, and the queue's
// Retry buttons aren't rebuilt under the mouse.
let shown = '';

function note(text, warning = false) {
  $('studio-note').textContent = text;
  $('studio-note').classList.toggle('warn', warning);
}

function action(task) {
  return async (event) => {
    const button = event?.currentTarget;
    if (button) button.disabled = true;
    try { await task(); }
    catch (error) { note(error.message, true); }
    finally {
      if (button) button.disabled = false;
      // The next check redraws, so buttons and boxes show the real state again after any action.
      shown = '';
    }
  };
}

function fileName(path) {
  return path.split(/[\\/]/).at(-1);
}

function previewRow(text, path) {
  const row = document.createElement('div');
  row.textContent = text;
  row.title = path;
  return row;
}

$('preview-folder-moves').onclick = action(async () => {
  $('apply-folder-moves').disabled = true;
  $('folder-move-summary').textContent = 'Checking the library…';
  $('folder-move-list').replaceChildren();
  folderMoves = await api.invoke('preview-folder-moves');
  const count = folderMoves.filter((move) => !move.blocked).length;
  const blocked = folderMoves.length - count;
  $('folder-move-summary').textContent = folderMoves.length
    ? `${count} ready to move. ${blocked} will stay in place.` : 'Files are already in their current group folders.';
  $('folder-move-list').replaceChildren(...folderMoves.map(({ from, to, blocked, reason }) => {
    const folder = to.split(/[\\/]/).slice(-3, -1).join(' / ');
    return previewRow(`${fileName(from)} → ${folder}${blocked ? ` · ${reason ?? 'name already in use'}` : ''}`, `${from}\n${to}`);
  }));
  $('apply-folder-moves').disabled = !count;
});

$('apply-folder-moves').onclick = async () => {
  $('apply-folder-moves').disabled = true;
  $('preview-folder-moves').disabled = true;
  try {
    const result = await api.invoke('apply-folder-moves', folderMoves);
    const skipped = result.skipped + result.errors.length;
    $('folder-move-summary').textContent = `Moved ${result.moved} ${result.moved === 1 ? 'file' : 'files'}. ${skipped} skipped or unable to move.`;
    $('folder-move-list').replaceChildren(...result.errors.map((error) => previewRow(error, error)));
  } catch (error) {
    $('folder-move-summary').textContent = error.message;
  } finally {
    folderMoves = [];
    $('preview-folder-moves').disabled = false;
  }
};

$('cleanup-rules').onsubmit = async (event) => {
  event.preventDefault();
  const button = $('preview-cleanup');
  button.disabled = true;
  try {
    const rules = { limitGb: $('cleanup-size').valueAsNumber, days: $('cleanup-days').valueAsNumber, keepTagged: $('cleanup-keep-tagged').checked };
    const plan = await api.invoke('preview-storage-cleanup', rules);
    const gb = (bytes) => `${(bytes / 1e9).toLocaleString(undefined, { maximumFractionDigits: 2 })} GB`;
    const free = plan.freeBytes == null ? 'Free space unavailable' : `${gb(plan.freeBytes)} free`;
    const count = plan.scheduled.length;
    $('cleanup-summary').textContent = `${free} on the drive for ${plan.folder}. ${count} ${count === 1 ? 'file' : 'files'} (${gb(plan.scheduledBytes)}) would go to the Recycle Bin. ${plan.protected.length} protected. Recycled files can still use disk space.`;
    $('cleanup-list').replaceChildren(
      ...plan.scheduled.map((item) => previewRow(`${fileName(item.file)} · ${gb(item.bytes)} · Recycle Bin`, item.file)),
      ...plan.protected.map((item) => previewRow(`${fileName(item.file)} · ${item.reason}`, item.file)));
  } catch (error) {
    $('cleanup-summary').textContent = error.message;
    $('cleanup-list').replaceChildren();
  } finally { button.disabled = false; }
};

async function loadInterrupted() {
  const files = await api.invoke('interrupted-recordings');
  $('interrupted-recordings').replaceChildren(...files.map((file) => {
    const row = document.createElement('div');
    row.className = 'row wrap';
    const label = document.createElement('span');
    label.textContent = fileName(file);
    const recover = document.createElement('button');
    recover.className = 'small';
    recover.textContent = 'Recover copy';
    recover.onclick = action(async () => {
      const saved = await api.invoke('recover-recording', file);
      await loadInterrupted();
      note(`Recovered ${fileName(saved)}.`);
    });
    const dismiss = document.createElement('button');
    dismiss.className = 'small';
    dismiss.textContent = 'Dismiss';
    dismiss.onclick = action(async () => {
      await api.invoke('dismiss-interrupted-recording', file);
      await loadInterrupted();
    });
    row.append(label, recover, dismiss);
    return row;
  }));
  if (!files.length) $('interrupted-recordings').textContent = 'No interrupted recordings found.';
}

$('find-interrupted').onclick = action(loadInterrupted);

$('archive-folder').onclick = action(async () => {
  const folder = await api.invoke('choose-archive-folder');
  if (!folder) return;
  archiveFolder = folder;
  $('archive-path').textContent = folder;
});

$('archive-enable').onclick = action(async () => {
  if (!archiveFolder) throw new Error('Choose an archive folder first.');
  await api.invoke('configure-media-archive', { folder: archiveFolder, days: $('archive-days').valueAsNumber });
  note('Automatic archiving is on.');
  await refreshStudio();
});

$('archive-disable').onclick = action(async () => {
  await api.invoke('configure-media-archive', { folder: null, days: 0 });
  note('Automatic archiving is off. Archived items remain in the library.');
  await refreshStudio();
});

$('archive-now').onclick = action(async () => {
  note('Checking the library for items to archive…');
  const count = await api.invoke('run-media-archive');
  note(count ? `Archived ${count} items.` : 'No items moved. Automatic archiving waits while a game or recording is active.');
});

$('measure-capture').onclick = action(async () => {
  note('Measuring capture performance…');
  const measured = await api.invoke('capture-performance-report');
  previousReport = latestReport;
  latestReport = measured;
  $('save-capture-baseline').disabled = false;
  drawCaptureReports();
  note('Capture performance report ready.');
});

$('save-capture-baseline').onclick = action(async () => {
  captureBaseline = await api.invoke('save-capture-baseline');
  drawCaptureReports();
  note('Capture baseline saved.');
});

api.invoke('capture-baseline').then((baseline) => {
  captureBaseline = baseline;
  drawCaptureReports();
}).catch((error) => note(error.message, true));

/** Adds the change from the earlier report, green when it went down and red when it went up. Changes under 5%,
 * or of a single frame, are noise and stay plain. */
function markChange(cell, before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return;
  const change = after - before;
  const share = before ? change / before : (change ? Infinity : 0);
  if (Math.abs(share) < 0.05 || Math.abs(change) < 1.5) return;
  const delta = document.createElement('span');
  delta.className = change < 0 ? 'delta better' : 'delta worse';
  delta.textContent = Number.isFinite(share) ? ` ${change < 0 ? '−' : '+'}${Math.round(Math.abs(share) * 100)}%` : ' new';
  cell.append(delta);
}

function drawCaptureReports() {
  const reports = [captureBaseline ? ['Baseline', captureBaseline] : ['Previous', previousReport],
    ['Latest', latestReport]].filter(([, report]) => report);
  if (!reports.length) return;
  const mib = (bytes) => `${(bytes / 1048576).toFixed(1)} MiB`;
  // The third entry, where there is one, is the number compared. Lower is better for all of them.
  const rows = [
    ['Build', (r) => `${r.version} · ${new Date(r.measuredAt).toLocaleString()}`],
    ['Capture', (r) => `${r.width}×${r.height} at ${r.fps} FPS · ${r.encoder ?? 'Encoder unavailable'}`],
    ['Buffer', (r) => `${r.bufferSeconds}s on ${r.diskBuffer ? 'disk' : 'RAM'}`],
    ['Recording', (r) => r.recording ? `${r.pauseable ? 'Pause enabled' : 'Shared encoder'}${r.separateWebcam ? ' · Separate webcam' : ''}` : 'Idle'],
    ['Capture CPU', (r) => `${r.cpu.toFixed(1)}%`, (r) => r.cpu],
    ['Peak capture memory', (r) => `${r.peakMemoryMb} MiB`, (r) => r.peakMemoryMb],
    ['Lagged / skipped frames', (r) => `${r.laggedFrames} / ${r.skippedFrames}`, (r) => r.laggedFrames + r.skippedFrames],
    ['Buffer data written', (r) => mib(r.bufferWriteBytes), (r) => r.bufferWriteBytes],
    ['Capture process I/O writes', (r) => mib(r.processWriteBytes), (r) => r.processWriteBytes],
    ['Replay saved in', (r) => `${r.saveMs} ms · ${mib(r.clipBytes)}`, (r) => r.saveMs],
  ];
  const result = document.createElement('table');
  const header = result.createTHead().insertRow();
  for (const heading of ['Metric', ...reports.map(([label]) => label)]) {
    const cell = document.createElement('th'); cell.textContent = heading; header.append(cell);
  }
  const body = result.createTBody();
  for (const [label, value, measure] of rows) {
    const row = body.insertRow();
    row.insertCell().textContent = label;
    for (const [, report] of reports) row.insertCell().textContent = value(report);
    if (measure && reports.length === 2) markChange(row.cells[2], measure(reports[0][1]), measure(reports[1][1]));
  }
  $('capture-reports').replaceChildren(result);
}

$('library-backup').onclick = action(async () => {
  note('Backing up the library…');
  const count = await api.invoke('backup-library');
  note(count === null ? 'Backup cancelled.' : `Backed up ${count} media files.`);
});

$('load-incidents').onclick = action(async () => {
  const incidents = await api.invoke('capture-incidents');
  $('capture-incidents').replaceChildren(...incidents.map(({ at, message }) => {
    const item = document.createElement('li');
    item.textContent = `${new Date(at).toLocaleString()} · ${message}`;
    return item;
  }));
  if (!incidents.length) note('No capture interruptions have been logged.');
});

$('library-restore').onclick = action(async () => {
  note('Restoring the library…');
  const count = await api.invoke('restore-library');
  note(count === null ? 'Restore cancelled.' : `Restored ${count} media files.`);
});

async function refreshStudio() {
  state = await api.invoke('studio-state');
  const drawn = JSON.stringify(state);
  if (drawn === shown) return;
  shown = drawn;
  const { prefs, jobs, selection } = state;
  const archiveKey = JSON.stringify([prefs.archiveFolder, prefs.archiveDays]);
  if (archiveKey !== previousArchive) {
    previousArchive = archiveKey;
    archiveFolder = prefs.archiveFolder;
    $('archive-path').textContent = archiveFolder ?? 'Automatic archiving is off.';
    $('archive-days').value = prefs.archiveDays || 30;
  }
  $('archive-now').disabled = $('archive-disable').disabled = !prefs.archiveFolder;
  if (!initialized) {
    $('recovery-seconds').value = prefs.recoverySeconds;
    $('recovery-size').value = prefs.recoveryMb || 500;
    const rules = state.storageRules ?? {};
    $('cleanup-size').value = rules.limitGb ?? 0;
    $('cleanup-days').value = rules.days ?? 0;
    $('cleanup-keep-tagged').checked = !!rules.keepTagged;
    initialized = true;
  }
  $('batch-selection').textContent = selection.length
    ? selection.length + ' clips selected in the library.'
    : 'Select clips in View all, then click Batch export.';
  const names = JSON.stringify(state.recipes);
  if (recipeNames !== names) {
    recipeNames = names;
    const previous = $('batch-recipe').value;
    $('batch-recipe').replaceChildren(...state.recipes.map((name) => new Option(name, name)));
    if (state.recipes.includes(previous)) $('batch-recipe').value = previous;
  }
  $('batch-add').disabled = !selection.length || !state.recipes.length;
  $('batch-game').checked = state.pauseInGame;
  $('batch-pause').textContent = state.paused ? 'Resume queue' : 'Pause queue';
  $('batch-jobs').replaceChildren(...jobs.map((job) => {
    const line = document.createElement('div');
    line.className = 'row studio-job';
    const label = document.createElement('span');
    label.textContent = fileName(job.file) + ' · ' + job.recipe + ' · ' + job.status;
    line.append(label);
    if (job.status === 'failed') {
      label.title = job.detail;
      label.textContent += ' · ' + job.detail;
      const retry = document.createElement('button');
      retry.className = 'small';
      retry.textContent = 'Retry';
      retry.onclick = action(() => api.invoke('control-batch', [state.paused, state.pauseInGame, job.id]));
      line.append(retry);
    }
    return line;
  }));
  $('recovery-restore').disabled = !state.recovery;
  const checkpoint = state.previousReplay ? 'Previous session checkpoint ' : 'Last checkpoint ';
  $('recovery-latest').textContent = state.recovery ? checkpoint + new Date(state.recovery).toLocaleString() : 'No recovery checkpoint yet.';
  $('watch-path').textContent = prefs.watchFolder || 'No watched folder.';
  $('watch-stop').disabled = !prefs.watchFolder;
}

$('batch-add').onclick = action(async () => {
  await api.invoke('enqueue-batch', { files: state.selection, recipe: $('batch-recipe').value });
  note('Clips queued. A pause takes effect after the active clip finishes.');
  await refreshStudio();
});
$('batch-pause').onclick = action(async () => {
  await api.invoke('control-batch', [!state.paused, state.pauseInGame, null]);
  await refreshStudio();
});
$('batch-game').onchange = action(() => api.invoke('control-batch', [state.paused, $('batch-game').checked, null]));
$('recovery-save').onclick = action(async () => {
  await api.invoke('configure-recovery', [Number($('recovery-seconds').value), Number($('recovery-size').value) || 500]);
  note('Replay recovery settings saved.');
});
$('recovery-restore').onclick = action(async () => {
  const path = await api.invoke('restore-replay');
  note('Restored ' + fileName(path) + ' to Clips.');
});
$('recovery-now').onclick = action(async () => {
  await api.invoke('checkpoint-now');
  note('Replay checkpoint saved.');
  await refreshStudio();
});
$('import-clips').onclick = action(async () => {
  const result = await api.invoke('import-clips');
  if (result.count || result.errors.length) note('Imported ' + result.count + ' clips. ' + result.errors.join(' '), result.errors.length > 0);
});
$('watch-folder').onclick = action(async () => { await api.invoke('set-watch-folder', [true, null]); await refreshStudio(); });
$('watch-stop').onclick = action(async () => { await api.invoke('set-watch-folder', [false, null]); await refreshStudio(); });

const roles = ['audio-game', 'audio-mic', 'audio-chat'];
$('audio-load').onclick = action(async () => {
  const setup = await api.invoke('audio-setup');
  const channels = setup.mixer ? [...setup.mixer.inputs, ...setup.mixer.outputs] : [];
  $('mixer-labels').textContent = channels.length
    ? channels.map(({ channel, name }) => name ? channel + ' · ' + name : channel).join('  /  ')
    : setup.mixerError;
  for (const role of roles) {
    const choices = [new Option('Keep current setup', '')];
    if (role === 'audio-game') choices.push(new Option('Automatic game audio', '-1'));
    for (const source of setup.sources) choices.push(new Option(source.label + (source.ownTrack ? ' · Separate' : ''), source.index));
    $(role).replaceChildren(...choices);
  }
  $('audio-roles').hidden = false;
});
$('audio-apply').onclick = action(async () => {
  await api.invoke('apply-audio-roles', roles.map((role) => $(role).value === '' ? null : Number($(role).value)));
  note('Audio roles saved. Capture is restarting if the track layout changed.');
});
$('audio-test').onclick = action(async () => {
  note('Play game and chat audio and speak into your mic now.');
  const tracks = await api.invoke('test-audio-tracks');
  $('audio-results').replaceChildren(...tracks.map((track) => {
    const line = document.createElement('p');
    line.textContent = 'Track ' + track.track + ' · ' + (track.error || (track.silent ? 'No signal' : track.db + ' dB peak'))
      + (track.duplicate ? ' · Matches track ' + track.duplicate : '');
    return line;
  }));
  note(tracks.length ? 'Audio test complete.' : 'No audio tracks in the capture.', !tracks.length);
});

refreshStudio().catch((error) => note(error.message, true));
setInterval(() => { if (!document.hidden) refreshStudio().catch((error) => note(error.message, true)); }, 1000);
api.ready();
