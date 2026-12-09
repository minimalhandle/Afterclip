// Tools: batch export, replay recovery, interrupted recordings, importing, the audio setup check, library backup,
// automatic archiving, the capture performance report and the capture interruption history.
const { test, expect, waitForCall, fixtures } = require('./helpers');

const note = (page) => page.locator('#studio-note');
const studio = fixtures.state().studio;
const selected = { studio: { ...studio, selection: [fixtures.state().media[0].file, fixtures.state().media[2].file] } };

test('folder moves show destinations and conflicts before applying', async ({ open }) => {
  const folderMoves = [
    { from: 'C:/Clips/Veyra 2.2.5/a.mp4', to: 'C:/Clips/Veyra/a.mp4', blocked: false },
    { from: 'C:/Clips/Veyra 2.2.3/b.mp4', to: 'C:/Clips/Veyra/b.mp4', blocked: true },
  ];
  const page = await open('studio', { folderMoves });
  await expect(page.locator('#apply-folder-moves')).toBeDisabled();
  await page.click('#preview-folder-moves');
  await expect(page.locator('#folder-move-list')).toContainText('a.mp4 → Clips / Veyra');
  await expect(page.locator('#folder-move-list')).toContainText('name already in use');
  await page.click('#apply-folder-moves');
  expect(await waitForCall(page, 'apply-folder-moves')).toEqual(folderMoves);
  await expect(page.locator('#folder-move-summary')).toContainText('Moved 1 file');
  await expect(page.locator('#apply-folder-moves')).toBeDisabled();
});

test('storage preview shows actual free space, eligible files and protected files', async ({ open }) => {
  const page = await open('studio', { cleanupPreview: {
    folder: 'D:/Afterclip', freeBytes: 8e9, scheduledBytes: 2e9,
    scheduled: [{ file: 'D:/Afterclip/Clips/Old.mp4', bytes: 2e9 }],
    protected: [{ file: 'D:/Afterclip/Clips/Starred.mp4', bytes: 3e9, reason: 'Favourite' }],
  } });
  await page.fill('#cleanup-size', '30');
  await page.fill('#cleanup-days', '14');
  await page.check('#cleanup-keep-tagged');
  await page.click('#preview-cleanup');
  expect(await waitForCall(page, 'preview-storage-cleanup')).toEqual({ limitGb: 30, days: 14, keepTagged: true });
  await expect(page.locator('#cleanup-summary')).toContainText('8 GB free');
  await expect(page.locator('#cleanup-list')).toContainText('Old.mp4 · 2 GB · Recycle Bin');
  await expect(page.locator('#cleanup-list')).toContainText('Starred.mp4 · Favourite');
});

test.describe('batch export', () => {
  test('with nothing selected it says how to choose clips, and Add is off', async ({ open }) => {
    const page = await open('studio');
    await expect(page.locator('#batch-selection')).toHaveText('Select clips in View all, then click Batch export.');
    await expect(page.locator('#batch-add')).toBeDisabled();
  });

  test('#batch-recipe and #batch-add queue the selected clips, and the queue shows each job', async ({ open }) => {
    const page = await open('studio', selected);
    await expect(page.locator('#batch-selection')).toHaveText('2 clips selected in the library.');
    await expect(page.locator('#batch-recipe option')).toHaveText(['Discord small']);
    await page.click('#batch-add');
    expect(await waitForCall(page, 'enqueue-batch')).toEqual({ files: selected.studio.selection, recipe: 'Discord small' });
    await expect(note(page)).toHaveText('Clips queued. A pause takes effect after the active clip finishes.');
    await expect(page.locator('#batch-jobs .studio-job')).toHaveCount(2);
    await expect(page.locator('#batch-jobs .studio-job').first()).toContainText('· Discord small · queued');
  });

  test('#batch-pause pauses and resumes the queue, and #batch-game waits during games', async ({ open }) => {
    const page = await open('studio');
    await expect(page.locator('#batch-game')).toBeChecked();
    await page.click('#batch-pause');
    expect(await waitForCall(page, 'control-batch')).toEqual([true, true, null]);
    await expect(page.locator('#batch-pause')).toHaveText('Resume queue');
    await page.click('#batch-game');
    expect(await waitForCall(page, 'control-batch', 2)).toEqual([true, false, null]);
  });

  test('a failed job says why and its Retry button runs it again', async ({ open }) => {
    const page = await open('studio', { studio: { ...studio, jobs: [{ id: 7, file: 'C:\\Clips\\a.mp4', recipe: 'Discord small', status: 'failed', detail: 'The clip is missing.' }] } });
    await expect(page.locator('#batch-jobs')).toContainText('a.mp4 · Discord small · failed · The clip is missing.');
    await page.click('#batch-jobs >> text=Retry');
    expect(await waitForCall(page, 'control-batch')).toEqual([false, true, 7]);
  });
});

test.describe('replay recovery', () => {
  test('#recovery-seconds, #recovery-size and #recovery-save set how much is kept', async ({ open }) => {
    const page = await open('studio');
    await page.selectOption('#recovery-seconds', '120');
    await page.fill('#recovery-size', '800');
    await page.click('#recovery-save');
    expect(await waitForCall(page, 'configure-recovery')).toEqual([120, 800]);
    await expect(note(page)).toHaveText('Replay recovery settings saved.');
  });

  test('#recovery-now saves a checkpoint, and #recovery-restore brings back the latest', async ({ open }) => {
    const page = await open('studio');
    await expect(page.locator('#recovery-latest')).toHaveText('No recovery checkpoint yet.');
    await expect(page.locator('#recovery-restore')).toBeDisabled();
    await page.click('#recovery-now');
    await waitForCall(page, 'checkpoint-now');
    await expect(note(page)).toHaveText('Replay checkpoint saved.');
    await expect(page.locator('#recovery-latest')).toHaveText(/^Last checkpoint /);
    await page.click('#recovery-restore');
    await waitForCall(page, 'restore-replay');
    await expect(note(page)).toHaveText('Restored Recovered replay.mp4 to Clips.');
  });
});

test.describe('interrupted recordings', () => {
  test('#find-interrupted lists them, with Recover copy and Dismiss', async ({ open }) => {
    const files = ['C:\\Rec\\Cut one.mp4', 'C:\\Rec\\Cut two.mp4'];
    const page = await open('studio', { interrupted: files });
    await page.click('#find-interrupted');
    await expect(page.locator('#interrupted-recordings .row')).toHaveCount(2);
    await page.locator('#interrupted-recordings .row').first().locator('text=Recover copy').click();
    expect(await waitForCall(page, 'recover-recording')).toBe(files[0]);
    await expect(note(page)).toHaveText('Recovered Recovered.mp4.');
    await page.locator('#interrupted-recordings .row').nth(1).locator('text=Dismiss').click();
    expect(await waitForCall(page, 'dismiss-interrupted-recording')).toBe(files[1]);
    await expect(page.locator('#interrupted-recordings .row')).toHaveCount(1);
  });

  test('with none it says so', async ({ open }) => {
    const page = await open('studio');
    await page.click('#find-interrupted');
    await expect(page.locator('#interrupted-recordings')).toHaveText('No interrupted recordings found.');
  });
});

test.describe('importing', () => {
  test('#import-clips imports and says how many', async ({ open }) => {
    const page = await open('studio');
    await page.click('#import-clips');
    await expect(note(page)).toHaveText('Imported 2 clips. ');
  });

  test('#watch-folder watches a folder, and #watch-stop stops', async ({ open }) => {
    const page = await open('studio');
    await expect(page.locator('#watch-stop')).toBeDisabled();
    await page.click('#watch-folder');
    expect(await waitForCall(page, 'set-watch-folder')).toEqual([true, null]);
    await expect(page.locator('#watch-path')).toHaveText('D:\\Incoming');
    await page.click('#watch-stop');
    expect(await waitForCall(page, 'set-watch-folder', 2)).toEqual([false, null]);
    await expect(page.locator('#watch-path')).toHaveText('No watched folder.');
  });
});

test.describe('audio setup check', () => {
  test('#audio-load reads the sources, #audio-game, #audio-mic and #audio-chat set roles, and #audio-apply saves them', async ({ open }) => {
    const page = await open('studio');
    await expect(page.locator('#audio-roles')).toBeHidden();
    await page.click('#audio-load');
    await expect(page.locator('#audio-roles')).toBeVisible();
    await expect(page.locator('#mixer-labels')).toHaveText('No Voicemeeter mixer found.');
    await expect(page.locator('#audio-mic option')).toHaveText(['Keep current setup', 'Desktop audio', 'Microphone · Separate']);
    await page.selectOption('#audio-game', '-1');
    await page.selectOption('#audio-mic', '1');
    await page.selectOption('#audio-chat', '');
    await page.click('#audio-apply');
    expect(await waitForCall(page, 'apply-audio-roles')).toEqual([-1, 1, null]);
    await expect(note(page)).toHaveText('Audio roles saved. Capture is restarting if the track layout changed.');
  });

  test('a Voicemeeter mixer\'s channels are named', async ({ open }) => {
    const page = await open('studio', { audioSetup: { ...fixtures.state().audioSetup, mixer: { inputs: [{ channel: 'Strip 1', name: 'Game' }], outputs: [{ channel: 'B1', name: '' }] } } });
    await page.click('#audio-load');
    await expect(page.locator('#mixer-labels')).toHaveText('Strip 1 · Game  /  B1');
  });

  test('#audio-test records a few seconds and reports each track', async ({ open }) => {
    const page = await open('studio');
    await page.click('#audio-test');
    await expect(page.locator('#audio-results p')).toHaveText(['Track 1 · -12.5 dB peak', 'Track 2 · No signal']);
    await expect(note(page)).toHaveText('Audio test complete.');
  });
});

test.describe('library backup and archiving', () => {
  test('#library-backup and #library-restore report how many files', async ({ open }) => {
    const page = await open('studio');
    await page.click('#library-backup');
    await expect(note(page)).toHaveText('Backed up 12 media files.');
    await page.click('#library-restore');
    await expect(note(page)).toHaveText('Restored 12 media files.');
    await page.evaluate(() => window.__mock.respond('backup-library', () => null));
    await page.click('#library-backup');
    await expect(note(page)).toHaveText('Backup cancelled.');
  });

  test('#archive-folder, #archive-days and #archive-enable turn on archiving; #archive-now and #archive-disable work once it is on', async ({ open }) => {
    const page = await open('studio');
    await expect(page.locator('#archive-path')).toHaveText('Automatic archiving is off.');
    await page.click('#archive-enable');
    await expect(note(page)).toHaveText('Choose an archive folder first.');
    await page.click('#archive-folder');
    await expect(page.locator('#archive-path')).toHaveText('E:\\Archive');
    await page.fill('#archive-days', '60');
    await page.click('#archive-enable');
    expect(await waitForCall(page, 'configure-media-archive')).toEqual({ folder: 'E:\\Archive', days: 60 });
    await expect(note(page)).toHaveText('Automatic archiving is on.');
    await expect(page.locator('#archive-now')).toBeEnabled();
    await page.click('#archive-now');
    await expect(note(page)).toHaveText('Archived 3 items.');
    await page.click('#archive-disable');
    expect(await waitForCall(page, 'configure-media-archive', 2)).toEqual({ folder: null, days: 0 });
    await expect(note(page)).toHaveText('Automatic archiving is off. Archived items remain in the library.');
  });
});

test.describe('capture reports', () => {
  test('#measure-capture shows a report, #save-capture-baseline keeps it, and a later run is compared', async ({ open }) => {
    const page = await open('studio');
    await expect(page.locator('#save-capture-baseline')).toBeDisabled();
    await page.click('#measure-capture');
    await expect(note(page)).toHaveText('Capture performance report ready.');
    await expect(page.locator('#capture-reports th')).toHaveText(['Metric', 'Latest']);
    await expect(page.locator('#capture-reports')).toContainText('1920×1080 at 60 FPS · NVENC H.264');
    await page.click('#save-capture-baseline');
    await expect(note(page)).toHaveText('Capture baseline saved.');
    await page.evaluate(() => { Object.assign(window.__mock.state.performanceReport, { cpu: 4.8, saveMs: 90 }); });
    await page.click('#measure-capture');
    await expect(page.locator('#capture-reports th')).toHaveText(['Metric', 'Baseline', 'Latest']);
    await expect(page.locator('#capture-reports .delta.worse')).toHaveText(' +100%');
    await expect(page.locator('#capture-reports .delta.better')).toHaveText(' −50%');
  });

  test('#load-incidents lists capture interruptions, or says there were none', async ({ open }) => {
    let page = await open('studio');
    await page.click('#load-incidents');
    await expect(note(page)).toHaveText('No capture interruptions have been logged.');
    page = await open('studio', { incidents: [{ at: fixtures.NOW - 60000, message: 'Switched from game capture to monitor capture.' }] });
    await page.click('#load-incidents');
    await expect(page.locator('#capture-incidents li')).toHaveText(['07/12/2026, 17:59:00 · Switched from game capture to monitor capture.']);
  });
});

test('a failing tool says why and gives its button back', async ({ open }) => {
  const page = await open('studio');
  await page.evaluate(() => window.__mock.respond('checkpoint-now', () => { throw 'The buffer is empty.'; }));
  await page.click('#recovery-now');
  await expect(note(page)).toHaveText('The buffer is empty.');
  await expect(note(page)).toHaveClass(/warn/);
  await expect(page.locator('#recovery-now')).toBeEnabled();
});
