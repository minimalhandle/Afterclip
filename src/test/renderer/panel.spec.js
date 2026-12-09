// The home panel: the capture card and its buttons, saving clips, recording, the offers that appear above it, and
// what the backend's events change. Each test names the button or feature it covers, as docs/TESTING.md lists them.
const { test, expect, waitForCall, callsTo, emit, resetCalls, fixtures } = require('./helpers');

test.describe('capture card', () => {
  test('#mic mutes the mic in clips and shows it', async ({ open }) => {
    const page = await open('panel');
    await page.click('#mic');
    await waitForCall(page, 'toggle-mic');
    await expect(page.locator('#mic')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#banner')).toHaveText('Mic muted in clips');
  });

  test('#clean-mic turns Clean Mic on and lights up', async ({ open }) => {
    const page = await open('panel');
    await page.click('#clean-mic');
    await waitForCall(page, 'toggle-clean-mic');
    await expect(page.locator('#clean-mic')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#banner')).toHaveText('Clean Mic is on');
  });

  test('#screenshot takes a screenshot', async ({ open }) => {
    const page = await open('panel');
    await page.click('#screenshot');
    await waitForCall(page, 'screenshot');
    await expect(page.locator('#banner')).toHaveText('Screenshot saved');
  });

  test('#record starts and stops a full recording, and #marker adds a marker while it runs', async ({ open }) => {
    const page = await open('panel');
    await expect(page.locator('#marker')).toBeHidden();
    await page.click('#record');
    await waitForCall(page, 'toggle-record');
    await expect(page.locator('#record')).toHaveText('Stop');
    await expect(page.locator('#capture-card')).toHaveClass(/recording/);
    await expect(page.locator('#capture-detail')).toContainText('Full recording running');
    await page.click('#marker');
    await waitForCall(page, 'add-marker');
    await expect(page.locator('#banner')).toHaveText('Marker 1 added');
    await page.click('#record');
    await waitForCall(page, 'toggle-record', 2);
    await expect(page.locator('#record')).toHaveText('Record');
    await expect(page.locator('#marker')).toBeHidden();
  });

  test('#record-pause pauses and resumes a pauseable recording', async ({ open }) => {
    const page = await open('panel', { settings: { pauseableRecording: true } });
    await expect(page.locator('#record-pause')).toBeHidden();
    await page.click('#record');
    await expect(page.locator('#record-pause')).toHaveText('Pause');
    await page.click('#record-pause');
    await waitForCall(page, 'pause-recording');
    await expect(page.locator('#record-pause')).toHaveText('Resume');
    await expect(page.locator('#capture-detail')).toContainText('Full recording paused');
    await expect(page.locator('#marker'), 'no markers while paused').toBeHidden();
  });

  test('#privacy-pause blocks capture and lights up until resumed', async ({ open }) => {
    const page = await open('panel');
    await page.click('#privacy-pause');
    await waitForCall(page, 'toggle-privacy');
    await expect(page.locator('#privacy-pause')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#privacy-pause')).toHaveAttribute('aria-label', 'Resume capture');
    await expect(page.locator('#buffer-note')).toHaveText('Privacy paused · picture and sound blocked');
    await page.click('#privacy-pause');
    await expect(page.locator('#privacy-pause')).toHaveAttribute('aria-pressed', 'false');
  });

  test('#restart-admin shows when a game needs administrator rights, and asks to restart', async ({ open }) => {
    const page = await open('panel', { capture: { mode: 'fallback', app: 'Harbor Siege', needsAdmin: true } });
    await expect(page.locator('#admin-text')).toHaveText('Harbor Siege is running as administrator, so Afterclip is recording its monitor instead.');
    await page.click('#restart-admin');
    await waitForCall(page, 'restart-admin');
  });

  test('#audio-missing-fix opens Audio settings when a source is unplugged', async ({ open }) => {
    const page = await open('panel', { status: { missingAudio: ['Headset (USB Audio)'] } });
    await expect(page.locator('#audio-missing-text')).toContainText("Headset (USB Audio) isn't connected");
    await page.click('#audio-missing-fix');
    await expect(page.locator('.pane[data-pane="audio"]')).toBeVisible();
  });

  test('#card-hdr-on and #card-hdr-dismiss answer the washed-out capture card hint', async ({ open }) => {
    const card = { settings: { captureCard: true, captureCardDevice: 'capture-card-1' }, capture: { mode: 'card', suggestCardHdr: true } };
    let page = await open('panel', card);
    await expect(page.locator('#card-hdr-hint')).toBeVisible();
    await page.click('#card-hdr-dismiss');
    await expect(page.locator('#card-hdr-hint')).toBeHidden();
    page = await open('panel', card);
    await page.click('#card-hdr-on');
    const saved = await waitForCall(page, 'save-settings');
    expect(saved.cardHdr).toBe(true);
    await expect(page.locator('#card-hdr-hint')).toBeHidden();
  });

  test('#card-preview shows the card picture and grows when clicked', async ({ open }) => {
    const page = await open('panel', { settings: { captureCard: true, captureCardDevice: 'capture-card-1' }, capture: { mode: 'card' } });
    await expect(page.locator('#card-preview')).toBeVisible();
    await waitForCall(page, 'card-preview');
    await page.click('#card-preview');
    await expect(page.locator('#card-preview')).toHaveClass(/big/);
  });

  test('#switch-capture-source and #switch-replay switch between the PC and the capture card', async ({ open }) => {
    const page = await open('panel', { settings: { captureCard: true, captureCardDevice: 'capture-card-1' }, capture: { mode: 'card' } });
    await expect(page.locator('#switch-capture-source')).toHaveText('Record this PC instead');
    await expect(page.locator('#summary')).toHaveText('Capture card · 4K · 2m buffer · 60 FPS');
    await page.selectOption('#switch-replay', '30');
    await page.click('#switch-capture-source');
    expect(await waitForCall(page, 'switch-capture-source')).toBe(30);
    await expect(page.locator('#switch-capture-source')).toHaveText('Record the capture card');
    await expect(page.locator('#switch-replay')).toHaveValue('');
    await page.click('#switch-capture-source');
    expect(await waitForCall(page, 'switch-capture-source', 2)).toBe(null);
  });

  test('the source switch is off while recording', async ({ open }) => {
    const page = await open('panel', { settings: { captureCard: true, captureCardDevice: 'capture-card-1' }, status: { recording: true } });
    await expect(page.locator('#switch-capture-source')).toBeDisabled();
    await expect(page.locator('#switch-capture-source')).toHaveAttribute('title', 'Stop recording before switching sources.');
  });

  test('a retained buffer can be saved after the capture source switches', async ({ open }) => {
    const page = await open('panel', { settings: { captureCard: true, captureCardDevice: 'capture-card-1', keepSwitchReplay: true } });
    await expect(page.locator('#save-previous-replay')).toBeHidden();
    await page.click('#switch-capture-source');
    await page.click('#save-previous-replay');
    await waitForCall(page, 'save-previous-replay');
    await expect(page.locator('#save-previous-replay')).toBeHidden();
    await expect(page.locator('#banner')).toContainText('Previous replay saved');
  });
});

test.describe('saving', () => {
  test('the length buttons choose what #save-clip saves', async ({ open }) => {
    const page = await open('panel');
    const lengths = page.locator('#lengths button');
    await expect(lengths).toHaveText(['15s', '30s', '1m', 'All']);
    await expect(page.locator('#save-clip')).toHaveText('Save last 30s');
    await expect(page.locator('#hint')).toHaveText('Press Alt+Shift+2 to save in-game');
    await lengths.nth(0).click();
    await expect(lengths.nth(0)).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('#save-clip')).toHaveText('Save last 15s');
    await page.click('#save-clip');
    expect(await waitForCall(page, 'clip')).toBe(15);
    await lengths.nth(3).click();
    await expect(page.locator('#save-clip')).toHaveText('Save whole buffer');
    await page.click('#save-clip');
    expect(await waitForCall(page, 'clip', 2)).toBe(0);
  });

  test('a saved clip shines the card, confirms, and shows in the list', async ({ open }) => {
    const page = await open('panel');
    const before = await page.locator('#media .item').count();
    await page.click('#save-clip');
    await expect(page.locator('#capture-card')).toHaveClass(/saved/);
    await expect(page.locator('#banner')).toHaveText('Saved 30s clip');
    await expect(page.locator('#media .item')).toHaveCount(Math.min(5, before + 1));
    await expect(page.locator('#media .item-title').first()).toHaveText('Desktop');
  });

  test('the buffer bar shows what is filled and what saving keeps', async ({ open }) => {
    const page = await open('panel');
    await expect(page.locator('#buffer-time')).toHaveText('1:35');
    await expect(page.locator('#buffer-note')).toHaveText('Last 30s selected');
    const filled = await page.locator('#buffer-filled').evaluate((e) => e.style.width);
    expect(parseFloat(filled)).toBeCloseTo(100 * 95 / 120, 0);
  });

  test('#instant-replay opens the instant replay, and is off until the buffer runs', async ({ open }) => {
    let page = await open('panel');
    await page.click('#instant-replay');
    await waitForCall(page, 'show-replay');
    page = await open('panel', { status: { buffering: false, waitingForGame: true } });
    await expect(page.locator('#instant-replay')).toBeDisabled();
    await expect(page.locator('#save-clip')).toBeDisabled();
    await expect(page.locator('#capture-title')).toHaveText('Waiting for a game');
    await expect(page.locator('#buffer-note')).toHaveText('Off until a game opens');
  });
});

test.describe('header', () => {
  test('#open-settings opens Settings, and #go-back and #crumb-root come back', async ({ open }) => {
    const page = await open('panel');
    await page.click('#open-settings');
    await expect(page.locator('#settings')).toBeVisible();
    await expect(page.locator('#settings-list .nav-item')).toHaveCount(6);
    await page.click('#settings-list [data-pane="video"]');
    await expect(page.locator('#crumb-now')).toHaveText('Video');
    await page.click('#crumb-root');
    await expect(page.locator('#settings-list')).toBeVisible();
    await page.click('#settings-list [data-pane="audio"]');
    await page.click('#go-back');
    await expect(page.locator('#settings-list')).toBeVisible();
    await page.click('#go-back');
    await expect(page.locator('#home')).toBeVisible();
  });

  test('#close-panel hides the panel', async ({ open }) => {
    const page = await open('panel');
    await page.click('#close-panel');
    await waitForCall(page, 'close-panel');
  });

  test('the summary names the quality, buffer and frame rate, or the game profile in use', async ({ open }) => {
    const page = await open('panel');
    await expect(page.locator('#summary')).toHaveText('Medium · 2m buffer · 60 FPS');
    await emit(page, 'profile', { game: 'skylinedrift.exe', bufferSeconds: 300 });
    await expect(page.locator('#summary')).toHaveText('Skyline Drift profile · 5m buffer');
  });
});

test.describe('offers above the capture card', () => {
  test('#update-now and #update-skip answer a ready update', async ({ open }) => {
    const ready = { update: { status: 'ready', version: '1.10.0', notes: '- Faster saves.', installsAt: fixtures.NOW + 10 * 60000 } };
    let page = await open('panel', ready);
    await expect(page.locator('#update-text')).toContainText('Update 1.10.0 is ready');
    await expect(page.locator('#update-text')).toContainText('Installs in about 10 min');
    await page.click('#update-notes summary');
    await expect(page.locator('#update-notes .patch-notes')).toContainText('Faster saves.');
    await page.click('#update-now');
    await waitForCall(page, 'install-update');
    page = await open('panel', ready);
    await page.click('#update-skip');
    await waitForCall(page, 'skip-update');
    await expect(page.locator('#update-card')).toBeHidden();
  });

  test('the update card shows downloading, installing and failed updates', async ({ open }) => {
    const page = await open('panel', { update: { status: 'downloading', version: '1.10.0' } });
    await expect(page.locator('#update-text')).toContainText('Downloading update 1.10.0');
    await expect(page.locator('#update-actions')).toBeHidden();
    await emit(page, 'update', { status: 'installing', version: '1.10.0' });
    await expect(page.locator('#update-text')).toContainText('Installing update 1.10.0');
    await emit(page, 'update', { status: 'failed', message: 'The update wasn\'t signed.' });
    await expect(page.locator('#update-text')).toContainText('The update wasn\'t signed.');
  });

  test('#whats-new-close dismisses the patch notes after an update', async ({ open }) => {
    const page = await open('panel', { settings: { seenVersion: '1.9.0' } });
    await expect(page.locator('#whats-new-title')).toHaveText("What's new in 1.9.1");
    await expect(page.locator('#whats-new-notes li')).toHaveCount(2);
    await page.click('#whats-new-close');
    await waitForCall(page, 'dismiss-patch-notes');
    await expect(page.locator('#whats-new')).toBeHidden();
  });

  test('#deck-install and #deck-dismiss answer the Stream Deck offer', async ({ open }) => {
    let page = await open('panel', { streamDeck: { offer: 'install', available: 'install' } });
    await expect(page.locator('#deck-offer-title')).toHaveText('Stream Deck found');
    await page.click('#deck-install');
    await waitForCall(page, 'install-stream-deck-plugin');
    await expect(page.locator('#deck-offer')).toBeHidden();
    await expect(page.locator('#banner')).toContainText('Finish in the Stream Deck app');
    page = await open('panel', { streamDeck: { offer: 'update', available: 'update' } });
    await expect(page.locator('#deck-install')).toHaveText('Update plugin');
    await page.click('#deck-dismiss');
    await waitForCall(page, 'dismiss-stream-deck-plugin');
    await expect(page.locator('#deck-offer')).toBeHidden();
  });

  test('#usage-yes and #usage-no answer the usage count question once', async ({ open }) => {
    let page = await open('panel', { settings: { usagePing: null } });
    await expect(page.locator('#usage-offer')).toBeVisible();
    await page.click('#usage-yes');
    expect((await waitForCall(page, 'save-settings')).usagePing).toBe(true);
    await expect(page.locator('#usage-offer')).toBeHidden();
    page = await open('panel', { settings: { usagePing: null } });
    await page.click('#usage-no');
    expect((await waitForCall(page, 'save-settings')).usagePing).toBe(false);
    await expect(page.locator('#usage-offer')).toBeHidden();
  });

  test('the usage question waits behind an update, patch notes or Stream Deck offer', async ({ open }) => {
    const page = await open('panel', { settings: { usagePing: null, seenVersion: '1.9.0' } });
    await expect(page.locator('#whats-new')).toBeVisible();
    await expect(page.locator('#usage-offer')).toBeHidden();
  });

  test('hotkeys held by another app are named on opening', async ({ open }) => {
    const page = await open('panel', { hotkeyFailures: ['Alt+Shift+1'] });
    await expect(page.locator('#banner')).toHaveText('These hotkeys are held by another app: Alt+Shift+1');
  });

  test('an interrupted recording is offered for recovery from the banner', async ({ open }) => {
    const page = await open('panel', { interrupted: ['C:\\Users\\Player\\Videos\\Afterclip\\Recordings\\Cut off.mp4'] });
    await expect(page.locator('#banner')).toContainText('A recording was cut off');
    await page.click('#banner .banner-action');
    await waitForCall(page, 'recover-recording');
    await expect(page.locator('#banner')).toHaveText('Recording recovered. It is in your recordings.');
  });
});

test.describe('backend events', () => {
  const banners = [
    [{ kind: 'clip-waiting', seconds: 5 }, 'Saving in 5 seconds, so what happens next is in the clip too.'],
    [{ kind: 'clip', ok: true, short: true, actualSeconds: 12, requestedSeconds: 30 }, 'Only 12s was buffered, so the clip is shorter than the 30s you asked for.'],
    [{ kind: 'recording-saved' }, 'Recording saved'],
    [{ kind: 'compressed', ok: true, megabytes: 96 }, 'Your 96 MB copy is ready to drag into any app.'],
    [{ kind: 'vertical', ok: true }, 'Your vertical copy is ready to drag into any app.'],
    [{ kind: 'discord', ok: true }, 'Sent to Discord'],
    [{ kind: 'trimmed', ok: true }, 'Your trimmed copy is ready to drag into any app.'],
    [{ kind: 'clip-extended', ok: true }, 'Pressed twice, so you get one longer clip. The shorter one is in the Recycle Bin.'],
    [{ kind: 'starred-clip', ok: true }, 'Saved and starred'],
    [{ kind: 'storage', removed: 2 }, 'Moved 2 old files to the Recycle Bin, as your storage settings ask.'],
    [{ kind: 'exported' }, 'Edited clip saved'],
    [{ kind: 'recovering', seconds: 3 }, 'Capture stopped after a problem. Starting it again in 3 seconds.'],
    [{ kind: 'recovered' }, 'Capture is running again. The buffer started over.'],
    [{ kind: 'buffer-on-disk', message: 'Memory is low, so the buffer moved to disk.' }, 'Memory is low, so the buffer moved to disk.'],
    [{ kind: 'privacy-reminder', message: 'Capture is still privacy paused.' }, 'Capture is still privacy paused.'],
    [{ kind: 'reel', ok: true, clips: 4, seconds: 125 }, "Your weekly reel is ready: 4 clips, 2:05. It's tagged #reel."],
    [{ kind: 'card', ok: true, cardOn: true, replaySaved: true }, 'Replay saved. Recording the capture card.'],
    [{ kind: 'camera', ok: true, cameraOn: true }, 'Webcam is on'],
    [{ kind: 'favourite', ok: true, favourite: true }, 'Starred your newest clip'],
    [{ kind: 'clip', ok: false, message: 'The buffer is empty.' }, 'The buffer is empty.'],
  ];
  test('each kind of feedback shows its message', async ({ open }) => {
    const page = await open('panel');
    for (const [feedback, text] of banners) {
      await emit(page, 'feedback', feedback);
      await expect(page.locator('#banner'), feedback.kind).toHaveText(text);
    }
  });

  test('capture modes name what is being recorded', async ({ open }) => {
    const page = await open('panel');
    const modes = [
      [{ mode: 'desktop' }, 'Recording primary monitor', 'Waiting for a game'],
      [{ mode: 'detecting', app: 'Harbor Siege' }, 'Connecting to Harbor Siege', 'Recording its monitor for now'],
      [{ mode: 'game', app: 'Harbor Siege' }, 'Harbor Siege', 'Game capture'],
      [{ mode: 'fallback', app: 'Harbor Siege' }, 'Harbor Siege', 'Recording its monitor'],
      [{ mode: 'private', app: 'Harbor Siege' }, 'Harbor Siege', 'Video hidden by Capture privacy'],
      [{ mode: 'manual' }, 'Manual capture', 'Pinned capture target'],
    ];
    for (const [capture, title, detail] of modes) {
      await emit(page, 'capture', capture);
      await expect(page.locator('#capture-title')).toHaveText(title);
      await expect(page.locator('#capture-detail')).toHaveText(detail);
    }
    await emit(page, 'status', { ...fixtures.state().status, state: 'error', message: 'The encoder stopped.' });
    await expect(page.locator('#capture-title')).toHaveText('Capture stopped');
    await expect(page.locator('#capture-card')).toHaveClass(/bad/);
  });

  test('a mic volume change from a Stream Deck dial reaches the form', async ({ open }) => {
    const page = await open('panel');
    await page.evaluate(() => { window.__mock.state.settings.audioSources[1].volume = 0.5; });
    await resetCalls(page);
    await emit(page, 'feedback', { kind: 'mic-volume' });
    await waitForCall(page, 'state');
    await expect.poll(() => page.evaluate(() => settings.audioSources[1].volume)).toBe(0.5);
  });

  test('panel-shown refreshes the panel', async ({ open }) => {
    const page = await open('panel');
    await resetCalls(page);
    await emit(page, 'panel-shown', null);
    await waitForCall(page, 'state');
    expect((await callsTo(page, 'media-page')).length).toBeGreaterThan(0);
  });
});
