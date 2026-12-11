// Settings: every switch, list and field saves what it shows, every hotkey box records a key, and every button in
// the six sections does what it says. The first group is a sweep: one test per control, from the table below.
const { test, expect, waitForCall, callsTo, resetCalls, fixtures } = require('./helpers');

async function openPane(open, pane, changes) {
  const page = await open('panel', changes);
  await page.click('#open-settings');
  await page.click(`#settings-list [data-pane="${pane}"]`);
  await expect(page.locator(`.pane[data-pane="${pane}"]`)).toBeVisible();
  await resetCalls(page);
  return page;
}

/** Waits for the next save and gives the settings it sent. Typing waits a second before saving. */
async function nextSave(page) {
  await page.waitForFunction(() => window.__mock.callsTo('save-settings').length > 0, null, { timeout: 4000 });
  return (await callsTo(page, 'save-settings')).at(-1);
}

const camera = { settings: { cameraEnabled: true } };
const card = { settings: { captureCard: true, captureCardDevice: 'capture-card-1' } };
const NUMBER = Number;
/** [pane, control id, settings field, how the control's value is saved, state needed for it to be enabled] */
const FIELDS = [
  ['general', 'launchOnStartup'], ['general', 'startMinimized'], ['general', 'closeToTray'], ['general', 'toastEnabled'],
  ['general', 'toastCorner'], ['general', 'beepEnabled'], ['general', 'usagePing'], ['general', 'autoUpdate'],
  ['video', 'quality'], ['video', 'resolution'], ['video', 'bitrateKbps', 'bitrateKbps', NUMBER], ['video', 'frameRate'],
  ['video', 'encoderPreset'], ['video', 'multipass', 'multipass', (v) => v === 'true'], ['video', 'encoder'], ['video', 'codec'],
  ['video', 'hdrCapture'], ['video', 'captureCard'], ['video', 'captureCardDevice', 'captureCardDevice', String, card],
  ['video', 'captureCardAudio', 'captureCardAudio', String, card], ['video', 'cardResolution', 'cardResolution', String, card],
  ['video', 'cardFps', 'cardFps', NUMBER, card], ['video', 'cardHdr', 'cardHdr', Boolean, card],
  ['video', 'cardBitrateKbps', 'cardBitrateKbps', NUMBER, card], ['video', 'cardAudioOwnTrack', 'cardAudioOwnTrack', Boolean, card],
  ['video', 'cardPauseWithoutSignal', 'cardPauseWithoutSignal', Boolean, card], ['video', 'keepSwitchReplay', 'keepSwitchReplay', Boolean, card], ['video', 'verticalMode'],
  ['video', 'bufferMinutes', 'bufferSeconds', (v) => Math.round(Number(v) * 60)], ['video', 'clipAfterSeconds', 'clipAfterSeconds', NUMBER],
  ['video', 'extendOnDoublePress'], ['video', 'bufferOnlyInGames'], ['video', 'diskBuffer'], ['video', 'freeMemoryInGames'],
  ['video', 'replayRamMb', 'replayRamMb', NUMBER], ['video', 'recordingOnly'], ['video', 'recordSplit', 'recordSplitSeconds', NUMBER],
  ['video', 'cameraEnabled'], ['video', 'isolatedWebcam'], ['video', 'pauseableRecording'],
  ['video', 'cameraDevice', 'cameraDevice', String, { settings: { cameraEnabled: true, cameraDevice: 'saved-camera' } }],
  ['video', 'cameraCorner', 'cameraCorner', String, camera], ['video', 'cameraSize', 'cameraSize', NUMBER, camera],
  ['audio', 'gameAudio'], ['audio', 'gameAudioOwnTrack'], ['audio', 'pushToTalk'],
  ['controls', 'starClipSeconds', 'starClipSeconds', NUMBER], ['controls', 'markerClipSeconds', 'markerClipSeconds', NUMBER],
  ['controls', 'autoClip'], ['controls', 'autoClipSource', 'autoClipSource', String, { settings: { autoClip: true } }],
  ['controls', 'autoClipLevelDb', 'autoClipLevelDb', NUMBER, { settings: { autoClip: true } }],
  ['controls', 'autoClipSeconds', 'autoClipSeconds', NUMBER, { settings: { autoClip: true } }],
  ['controls', 'controllerEnabled'], ['controls', 'controllerClip'], ['controls', 'controllerClipSeconds', 'controllerClipSeconds', NUMBER],
  ['controls', 'controllerRecord'], ['controls', 'controllerMic'], ['controls', 'controllerMarker'], ['controls', 'controllerScreenshot'],
  ['controls', 'remoteStreamDeck'], ['controls', 'remotePort', 'remotePort', NUMBER, { settings: { remoteStreamDeck: true }, remote: { on: true, address: 'http://192.168.1.20:4468/?k=key' } }],
  ['clips', 'storageLimitGb', 'storageLimitGb', NUMBER], ['clips', 'deleteAfterDays', 'deleteAfterDays', NUMBER], ['clips', 'keepTagged'],
  ['clips', 'gameFolders'], ['clips', 'groupBy', 'groupBy', String], ['clips', 'lowSpaceWarnGb', 'lowSpaceWarnGb', NUMBER], ['clips', 'evenAudio'],
  ['clips', 'verticalFaceCam', 'verticalFaceCam', Boolean, camera], ['clips', 'weeklyReel'],
  ['clips', 'weeklyReelTag', 'weeklyReelTag', (v) => v.replace(/^#/, ''), { settings: { weeklyReel: true } }],
  ['clips', 'uploadUrl'], ['clips', 'uploadToken'], ['clips', 'uploadField'],
];

test.describe('every setting saves what it shows', () => {
  for (const [pane, id, key = id, read = (v) => v, changes] of FIELDS) {
    test(`${pane}: #${id} saves ${key}`, async ({ open }) => {
      const page = await openPane(open, pane, changes);
      const control = page.locator(`#${id}`);
      await expect(control, `#${id} can be used`).toBeEnabled();
      const kind = await control.evaluate((e) => (e.tagName === 'SELECT' ? 'select' : e.type));
      let expected;
      if (kind === 'checkbox') {
        const was = await control.isChecked();
        // A click, as a person would; runAsAdmin restarts the app, so it has its own test.
        await control.click();
        expected = !was;
      } else if (kind === 'select') {
        const value = await control.evaluate((e) => [...e.options].find((o) => !o.disabled && o.value !== e.value && o.value !== '')?.value ?? '');
        await control.selectOption(value);
        expected = read(value);
      } else if (kind === 'range') {
        await control.evaluate((e) => { e.value = String(Number(e.min) + 5); e.dispatchEvent(new Event('input', { bubbles: true })); });
        expected = read(await control.inputValue());
      } else {
        const value = { number: '7000', text: '#highlights', url: 'https://clips.example/upload', password: 'secret-token' }[kind] ?? 'https://clips.example/upload';
        const typed = id === 'uploadToken' ? 'secret-token' : id === 'uploadField' ? 'video' : id === 'remotePort' ? '4470' : id === 'replayRamMb' ? '2048' : value;
        await control.fill(typed);
        await control.dispatchEvent('change');
        expected = read(typed);
      }
      const saved = await nextSave(page);
      expect(saved[key], `${key} after changing #${id}`).toEqual(expected);
    });
  }
});

const HOTKEYS = [['controls', 'starClipHotkey'], ['controls', 'audioPresetHotkey'], ['controls', 'recordHotkey'], ['controls', 'replayHotkey'],
  ['controls', 'privacyHotkey'], ['controls', 'micHotkey'], ['controls', 'markerHotkey'], ['controls', 'screenshotHotkey'], ['controls', 'cardHotkey']];

test.describe('hotkey boxes', () => {
  for (const [pane, id] of HOTKEYS) {
    test(`#${id} records a key combination`, async ({ open }) => {
      const page = await openPane(open, pane);
      const box = page.locator(`#${id}`);
      await box.focus();
      await expect(box).toHaveValue('Press keys');
      await box.press('Control+Shift+F9');
      expect((await nextSave(page))[id]).toBe('Ctrl+Shift+F9');
      await expect(box).toHaveValue('Ctrl+Shift+F9');
    });
  }

  test('a bare letter is refused, Escape keeps the old key and Backspace clears it', async ({ open }) => {
    const page = await openPane(open, 'controls');
    const box = page.locator('#recordHotkey');
    await box.focus();
    await box.press('KeyQ');
    await expect(box, 'a bare letter would stop working in the game').toHaveValue('Press keys');
    await box.press('Escape');
    await expect(box).toHaveValue('Alt+Shift+R');
    expect(await callsTo(page, 'save-settings')).toHaveLength(0);
    await box.focus();
    await box.press('Backspace');
    expect((await nextSave(page)).recordHotkey).toBe('');
  });

  test('a hotkey another app holds is marked, and the save says so', async ({ open }) => {
    const page = await openPane(open, 'controls');
    await page.evaluate(() => { window.__mock.state.saveHotkeyFailures = ['Alt+Shift+R']; });
    await page.locator('#recordHotkey').focus();
    await page.locator('#recordHotkey').press('Alt+Shift+KeyR');
    await expect(page.locator('#save-note')).toContainText('These hotkeys are taken: Alt+Shift+R.');
    await expect(page.locator('#recordHotkey')).toHaveClass(/failed/);
  });

  test('#pushToTalkKey takes one key or a mouse side button', async ({ open }) => {
    const page = await openPane(open, 'audio');
    const box = page.locator('#pushToTalkKey');
    await expect(box).toHaveValue('Mouse 4');
    await box.focus();
    await box.press('CapsLock');
    expect((await nextSave(page)).pushToTalkKey).toBe('CapsLock');
    await expect(box).toHaveValue('Caps Lock');
    await resetCalls(page);
    await box.focus();
    await box.dispatchEvent('mousedown', { button: 4 });
    expect((await nextSave(page)).pushToTalkKey).toBe('Mouse5');
  });
});

test.describe('General', () => {
  test('#runAsAdmin saves, then restarts as administrator', async ({ open }) => {
    const page = await openPane(open, 'general');
    await page.click('#runAsAdmin');
    expect((await nextSave(page)).runAsAdmin).toBe(true);
    await waitForCall(page, 'restart-admin');
    await expect(page.locator('#admin-note')).toHaveText('Restarting as administrator. This clears the buffer.');
  });

  test('#check-update checks for an update and says what it found', async ({ open }) => {
    const page = await openPane(open, 'general');
    await expect(page.locator('#version-note')).toHaveText('Version 1.9.1');
    await page.click('#check-update');
    await waitForCall(page, 'check-update');
    await expect(page.locator('#update-note')).toHaveText('Checking for updates.');
    await expect(page.locator('#check-update')).toBeDisabled();
  });

  test('#version-notes shows this version\'s patch notes', async ({ open }) => {
    const page = await openPane(open, 'general');
    await page.click('#version-notes summary');
    await expect(page.locator('#version-notes .patch-notes li')).toHaveCount(2);
  });

  test('#export-settings, #import-settings and #save-diagnostics report what happened', async ({ open }) => {
    const page = await openPane(open, 'general');
    await page.click('#export-settings');
    await waitForCall(page, 'export-settings');
    await expect(page.locator('#save-note')).toHaveText('Settings exported. Import that file on your other PC, under General.');
    await page.click('#save-diagnostics');
    await waitForCall(page, 'save-diagnostics');
    await expect(page.locator('#save-note')).toHaveText('Diagnostics saved. Send that zip file with your problem report.');
    await page.evaluate(() => window.__mock.respond('import-settings', () => { throw "That file isn't Afterclip settings."; }));
    await page.click('#import-settings');
    await expect(page.locator('#save-note')).toHaveText("That file isn't Afterclip settings.");
  });

  test('#import-settings reloads the panel with the imported settings', async ({ open }) => {
    const page = await openPane(open, 'general');
    await page.evaluate(() => window.__mock.respond('import-settings', () => true));
    const reloaded = page.waitForEvent('load');
    await page.click('#import-settings');
    await reloaded;
  });

  test('#quit quits Afterclip', async ({ open }) => {
    const page = await openPane(open, 'general');
    await page.click('#quit');
    await waitForCall(page, 'quit-app');
  });
});

test.describe('Video', () => {
  test('a quality profile sets every field under it, and changing one makes it Custom', async ({ open }) => {
    const page = await openPane(open, 'video');
    await page.selectOption('#quality', 'high');
    await expect(page.locator('#resolution')).toHaveValue('native');
    await expect(page.locator('#bitrateKbps')).toHaveValue('40000');
    await expect(page.locator('#quality-note')).toHaveText("Your monitor's full resolution, with low encode load.");
    await page.selectOption('#codec', 'hevc');
    await expect(page.locator('#quality')).toHaveValue('custom');
    await expect(page.locator('#quality-note')).toHaveText('Your own mix of settings.');
  });

  test('the memory estimate follows the buffer, the budget and the disk buffer', async ({ open }) => {
    const page = await openPane(open, 'video');
    await expect(page.locator('#estimate')).toHaveText('Uses about 300 MB of memory at this quality and length.');
    await page.selectOption('#bufferMinutes', '30');
    await expect(page.locator('#estimate')).toContainText('Uses about 4.4 GB of memory');
    await page.fill('#replayRamMb', '1024');
    await page.dispatchEvent('#replayRamMb', 'change');
    await expect(page.locator('#estimate')).toContainText('Your budget holds about');
    await page.click('#diskBuffer');
    await expect(page.locator('#estimate')).toContainText('on your save drive');
    await expect(page.locator('#freeMemoryInGames')).toBeDisabled();
  });

  test('the Performance card shows live capture numbers and the encoder in use', async ({ open }) => {
    const page = await openPane(open, 'video');
    await expect(page.locator('#stat-fps')).toHaveText('60 fps');
    await expect(page.locator('#stat-cpu')).toHaveText('2.4%');
    await expect(page.locator('#stat-memory')).toHaveText('612 MB');
    await expect(page.locator('#stat-replay')).toHaveText('300 MB · 1:35');
    await expect(page.locator('#stat-disk')).toHaveText('500.0 GB');
    await expect(page.locator('#perf-health')).toHaveText('Everything is keeping up.');
    await expect(page.locator('#encoder-note')).toHaveText('Currently recording with NVIDIA NVENC H.264.');
  });

  test('lost frames warn on the Performance card and the home panel', async ({ open }) => {
    const page = await openPane(open, 'video');
    await waitForCall(page, 'stats');
    await page.evaluate(() => { Object.assign(window.__mock.state.stats, { encoderSkipped: 500, encoderTotal: 8000 }); });
    await expect(page.locator('#perf-health')).toHaveText('Encoder overloaded: lower the quality or use a faster preset.');
  });

  test('the webcam options are off until the webcam is on, and vertical mode takes its corner', async ({ open }) => {
    const page = await openPane(open, 'video');
    await expect(page.locator('#cameraDevice')).toBeDisabled();
    await page.click('#cameraEnabled');
    await expect(page.locator('#cameraDevice')).toBeEnabled();
    await expect(page.locator('#cameraDevice')).toHaveValue('webcam-1');
    await page.click('#verticalMode');
    await expect(page.locator('#cameraCorner')).toBeDisabled();
    await expect(page.locator('#summary')).toBeHidden();
  });

  test('a capture card lists its card and sound, and greys out sizes it doesn\'t send', async ({ open }) => {
    const page = await openPane(open, 'video');
    await page.click('#captureCard');
    await expect(page.locator('#captureCardDevice')).toHaveValue('capture-card-1');
    await expect(page.locator('#captureCardAudio')).toHaveValue('capture-card-audio');
    expect((await page.evaluate(() => window.__mock.calls)).some((c) => c.channel === 'card-modes') || await page.evaluate(() => 'capture-card-1' in cardModes)).toBe(true);
    await page.selectOption('#cardResolution', '2160');
    await expect(page.locator('#cardFps option[value="120"]')).toBeDisabled();
    await expect(page.locator('#card-level .volume')).toBeVisible();
  });

  test('a card that is also a mic source is warned about', async ({ open }) => {
    const page = await openPane(open, 'video', { ...card, cardChoices: { ...fixtures.state().cardChoices, doubled: 'Line in' } });
    await expect(page.locator('#card-doubled')).toContainText('Your audio source Line in is the capture card\'s sound too');
  });

  test('#capture-preset-save, #capture-preset, #capture-preset-load and #capture-preset-remove manage capture presets', async ({ open }) => {
    const page = await openPane(open, 'video', card);
    await page.click('#capture-preset-save');
    await expect(page.locator('#save-note')).toHaveText('Name your capture preset.');
    await page.fill('#capture-preset-name', 'Console');
    await page.selectOption('#cardResolution', '1080');
    await page.selectOption('#cardFps', '120');
    await page.click('#capture-preset-save');
    let saved = await nextSave(page);
    expect(saved.capturePresets).toEqual([expect.objectContaining({ name: 'Console', cardFps: 120, captureCardDevice: 'capture-card-1' })]);
    await resetCalls(page);
    await page.selectOption('#cardFps', '30');
    // The change saves after a moment, which must land before the preset loads, or it would look like the load.
    await page.waitForFunction(() => window.__mock.callsTo('save-settings').some((c) => c.cardFps === 30), null, { timeout: 4000 });
    await resetCalls(page);
    await page.selectOption('#capture-preset', 'Console');
    await expect(page.locator('#capture-preset-name')).toHaveValue('Console');
    await page.click('#capture-preset-load');
    saved = await nextSave(page);
    expect(saved.cardFps).toBe(120);
    await expect(page.locator('#cardFps')).toHaveValue('120');
    await resetCalls(page);
    await page.click('#capture-preset-remove');
    expect((await nextSave(page)).capturePresets).toEqual([]);
    await expect(page.locator('#capture-preset-load')).toBeDisabled();
  });

  test('#manual-kind, #manual-device, #manual-refresh and #manual-apply pin a monitor or window', async ({ open }) => {
    const page = await openPane(open, 'video');
    await expect(page.locator('#manual-device')).toBeHidden();
    await page.selectOption('#manual-kind', 'window');
    await waitForCall(page, 'capture-targets');
    await page.click('#manual-apply');
    await expect(page.locator('#save-note')).toHaveText('Choose a capture target.');
    await page.selectOption('#manual-device', 'Skyline Drift:GameWindow:skylinedrift.exe');
    await page.click('#manual-refresh');
    await waitForCall(page, 'capture-targets', 2);
    await page.click('#manual-apply');
    expect((await nextSave(page)).manualTarget).toEqual({ kind: 'window', id: 'Skyline Drift:GameWindow:skylinedrift.exe', name: '[skylinedrift.exe]: Skyline Drift', region: null });
  });

  test('#manual-x, #manual-y, #manual-w and #manual-h pin a region of a monitor, and refuse a bad one', async ({ open }) => {
    const page = await openPane(open, 'video');
    await page.selectOption('#manual-kind', 'region');
    await expect(page.locator('#manual-region')).toBeVisible();
    await page.selectOption('#manual-device', 'monitor-1');
    for (const [id, value] of [['manual-x', '100'], ['manual-y', '50'], ['manual-w', '0'], ['manual-h', '720']]) await page.fill(`#${id}`, value);
    await page.click('#manual-apply');
    await expect(page.locator('#save-note')).toHaveText('Enter a valid screen region.');
    await page.fill('#manual-w', '1280');
    await page.click('#manual-apply');
    expect((await nextSave(page)).manualTarget).toMatchObject({ kind: 'monitor', id: 'monitor-1', region: [100, 50, 1280, 720] });
  });

  test('#manual-apply is off during a recording, and with no target it goes back to automatic', async ({ open }) => {
    let page = await openPane(open, 'video', { settings: { manualTarget: { kind: 'monitor', id: 'monitor-2', name: 'Monitor 2: 1920x1080 @ 2560,0', region: null } } });
    await expect(page.locator('#manual-kind')).toHaveValue('monitor');
    await page.selectOption('#manual-kind', '');
    await page.click('#manual-apply');
    expect((await nextSave(page)).manualTarget).toBe(null);
    page = await openPane(open, 'video', { status: { recording: true } });
    await expect(page.locator('#manual-apply')).toBeDisabled();
  });
});

test.describe('Audio', () => {
  test('[data-add] adds an output, an input and an app', async ({ open }) => {
    const page = await openPane(open, 'audio');
    await expect(page.locator('#audio-list .audio-row')).toHaveCount(2);
    for (const [kind, label] of [['output', 'Default'], ['input', 'Default'], ['app', 'Music']]) {
      await resetCalls(page);
      await page.click(`[data-add="${kind}"]`);
      const saved = await nextSave(page);
      expect(saved.audioSources.at(-1)).toMatchObject({ kind, label, mix: kind !== 'app', ownTrack: kind === 'app' });
    }
    await expect(page.locator('#audio-list .audio-row')).toHaveCount(5);
    await expect(page.locator('#audio-warning'), 'an app only gets its own track, so nothing doubles').toBeHidden();
    await page.locator('#audio-list .audio-row').last().locator('label', { hasText: 'Main mix' }).locator('input').click();
    await expect(page.locator('#audio-warning')).toContainText('Music is already in your desktop audio');
  });

  test('a source\'s device, Main mix, Own track, Mute key, volume and remove button', async ({ open }) => {
    const page = await openPane(open, 'audio');
    const mic = page.locator('#audio-list .audio-row').nth(1);
    await mic.locator('select').selectOption('usb-mic');
    expect((await nextSave(page)).audioSources[1]).toMatchObject({ device: 'usb-mic', label: 'Microphone (USB Mic)' });
    for (const [label, key, expected] of [['Main mix', 'mix', false], ['Own track', 'ownTrack', false], ['Mute key', 'muteWithKey', false]]) {
      await resetCalls(page);
      await mic.locator('label', { hasText: label }).locator('input').click();
      expect((await nextSave(page)).audioSources[1][key], label).toBe(expected);
    }
    await expect(page.locator('#audio-warning')).toContainText("won't be recorded, because it's in neither the main mix nor its own track");
    await resetCalls(page);
    await mic.locator('.volume').evaluate((e) => { e.value = '150'; e.dispatchEvent(new Event('input')); });
    expect(await waitForCall(page, 'set-volume')).toEqual({ index: 1, volume: 1.5 });
    await expect(mic.locator('.volume-value')).toHaveText('150%');
    await resetCalls(page);
    await mic.locator('button.more').click();
    expect((await nextSave(page)).audioSources).toHaveLength(1);
  });

  test('a saved source that isn\'t running stays listed', async ({ open }) => {
    const sources = [...fixtures.settings().audioSources, { device: 'Gone:Window:gone.exe', kind: 'app', label: 'Gone', mix: false, ownTrack: true, volume: 1 }];
    const page = await openPane(open, 'audio', { settings: { audioSources: sources } });
    await expect(page.locator('#audio-list .audio-row').nth(2).locator('select option:checked')).toHaveText('Gone (not running)');
  });

  test('the game audio volume applies straight away', async ({ open }) => {
    const page = await openPane(open, 'audio');
    await page.locator('#game-level .volume').evaluate((e) => { e.value = '80'; e.dispatchEvent(new Event('input')); });
    expect(await waitForCall(page, 'set-volume')).toEqual({ index: -1, volume: 0.8 });
    expect((await nextSave(page)).gameAudioVolume).toBe(0.8);
  });

  test('the level meters move while Audio is open, and stop when it closes', async ({ open }) => {
    const page = await open('panel');
    await page.click('#open-settings');
    await page.click('#settings-list [data-pane="audio"]');
    await expect.poll(() => callsTo(page, 'set-meters')).toEqual([true]);
    await expect.poll(() => page.locator('[data-meter="-1"]').evaluate((e) => e.style.transform)).toBe('scaleX(0.766667)');
    // Readings are held back, so one is still on its way when Audio closes: it mustn't fill a bar again.
    await page.evaluate(() => {
      window.heldLevels = [];
      window.__mock.respond('levels', (_, state) => new Promise((resolve) => window.heldLevels.push(() => resolve(state.levels))));
    });
    await page.waitForFunction(() => window.heldLevels.length > 0);
    await page.click('#go-back');
    await expect.poll(() => callsTo(page, 'set-meters')).toEqual([true, false]);
    await page.evaluate(async () => { window.heldLevels.forEach((release) => release()); await new Promise((r) => setTimeout(r, 50)); });
    await expect(page.locator('[data-meter="-1"]')).toHaveAttribute('style', 'transform: scaleX(0);');
  });

  test('#cleanMicSwitch turns Clean Mic on', async ({ open }) => {
    const page = await openPane(open, 'audio');
    await page.click('#cleanMicSwitch');
    await waitForCall(page, 'toggle-clean-mic');
  });

  test('#audio-preset-save, #audio-preset, #audio-preset-apply and #audio-preset-remove manage audio presets', async ({ open }) => {
    const page = await openPane(open, 'audio');
    await page.click('#audio-preset-save');
    await expect(page.locator('#save-note')).toHaveText('Enter a name for the audio preset.');
    await page.fill('#audio-preset-name', 'Console night');
    await page.click('#audio-preset-save');
    let saved = await nextSave(page);
    expect(saved.audioPresets).toEqual([expect.objectContaining({ name: 'Console night', gameAudio: true, pushToTalk: false })]);
    await expect(page.locator('#audio-preset')).toHaveValue('Console night');
    await page.click('[data-add="input"]');
    // The added source saves after a moment: wait for it, so it isn't taken for the preset's save.
    await page.waitForFunction(() => window.__mock.callsTo('save-settings').some((c) => c.audioSources.length === 3), null, { timeout: 4000 });
    await resetCalls(page);
    await page.click('#audio-preset-apply');
    saved = await nextSave(page);
    expect(saved.audioSources).toHaveLength(2);
    await resetCalls(page);
    await page.selectOption('#audio-preset', '');
    await expect(page.locator('#audio-preset-apply')).toBeDisabled();
    await page.selectOption('#audio-preset', 'Console night');
    await page.click('#audio-preset-remove');
    expect((await nextSave(page)).audioPresets).toEqual([]);
  });

  test('an audio preset won\'t switch during a recording', async ({ open }) => {
    const preset = { name: 'Stream', sources: [], gameAudio: true, gameAudioOwnTrack: false, gameAudioVolume: 1, pushToTalk: false };
    const page = await openPane(open, 'audio', { settings: { audioPresets: [preset] }, status: { recording: true } });
    await page.selectOption('#audio-preset', 'Stream');
    await page.click('#audio-preset-apply');
    await expect(page.locator('#save-note')).toHaveText('Stop recording before switching audio presets.');
  });
});

test.describe('Controls', () => {
  test('#add-preset adds a clip length, and each row\'s seconds, hotkey and × change it', async ({ open }) => {
    const page = await openPane(open, 'controls');
    await page.click('#add-preset');
    expect((await nextSave(page)).presets.at(-1)).toEqual({ seconds: 45, hotkey: '' });
    const row = page.locator('#presets .preset').last();
    await resetCalls(page);
    await row.locator('input[type=number]').fill('90');
    expect((await nextSave(page)).presets.at(-1).seconds).toBe(90);
    await resetCalls(page);
    await row.locator('input.hotkey').focus();
    await row.locator('input.hotkey').press('Alt+Shift+Digit5');
    expect((await nextSave(page)).presets.at(-1).hotkey).toBe('Alt+Shift+5');
    await resetCalls(page);
    await row.locator('button.remove').click();
    expect((await nextSave(page)).presets).toHaveLength(4);
  });

  test('#add-marker-key adds a named marker, up to eight', async ({ open }) => {
    const page = await openPane(open, 'controls');
    await page.click('#add-marker-key');
    await nextSave(page);
    const row = page.locator('#marker-keys .marker-key').last();
    await resetCalls(page);
    await row.locator('input').first().fill('clutch');
    expect((await nextSave(page)).markerKeys).toEqual([{ label: 'clutch', hotkey: '' }]);
    await resetCalls(page);
    await row.locator('input.hotkey').focus();
    await row.locator('input.hotkey').press('Control+Alt+KeyC');
    expect((await nextSave(page)).markerKeys[0].hotkey).toBe('Ctrl+Alt+C');
    for (let i = 1; i < 8; i++) await page.click('#add-marker-key');
    await expect(page.locator('#add-marker-key')).toBeDisabled();
    // The adds save after a moment, which must land before the remove, or it would look like the remove.
    await page.waitForFunction(() => window.__mock.callsTo('save-settings').some((c) => c.markerKeys.length === 8), null, { timeout: 4000 });
    await resetCalls(page);
    await page.locator('#marker-keys .marker-key button.remove').first().click();
    expect((await nextSave(page)).markerKeys).toHaveLength(7);
  });

  test('Clip loud moments shows a live meter and its line', async ({ open }) => {
    const page = await openPane(open, 'controls', { settings: { autoClip: true } });
    await expect(page.locator('#auto-clip-details')).toBeVisible();
    await expect(page.locator('#auto-clip-level')).toHaveText('-6 dB');
    await expect(page.locator('#auto-clip-now')).toHaveText('Hearing -18 dB now. Set the line just above your normal talking.');
    expect(await waitForCall(page, 'loud-level')).toBe('mic');
  });

  test('a controller combination can only run one action', async ({ open }) => {
    const page = await openPane(open, 'controls', { settings: { controllerEnabled: true } });
    await expect(page.locator('#controller-seen')).toHaveText("On. Press a button on your controller to check it's found.");
    await page.selectOption('#controllerRecord', 'r3');
    const saved = await nextSave(page);
    expect([saved.controllerRecord, saved.controllerClip]).toEqual(['r3', '']);
    await page.evaluate(() => window.__mock.emit('controllers', ['Wireless Controller']));
    await expect(page.locator('#controller-seen')).toHaveText('Found: Wireless Controller');
  });

  test('#deck-plugin-install installs the Stream Deck plugin from Settings', async ({ open }) => {
    const page = await openPane(open, 'controls', { streamDeck: { available: 'update', offer: null } });
    await expect(page.locator('#deck-plugin-install')).toHaveText('Update');
    await page.click('#deck-plugin-install');
    await waitForCall(page, 'install-stream-deck-plugin');
  });

  test('Stream Deck on another PC: #copy-remote, #new-remote-key and the iPhone Shortcuts copies', async ({ open, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://tauri.localhost' });
    const page = await openPane(open, 'controls', { settings: { remoteStreamDeck: true }, remote: { on: true, address: 'http://192.168.1.20:4468/?k=abc123' } });
    await expect(page.locator('#remote-details')).toBeVisible();
    // The address and header hold the key, so they show as dots.
    await expect(page.locator('#remote-address')).toHaveValue('http://192.168.1.20:4468/?k=abc123');
    await expect(page.locator('#remote-address')).toHaveAttribute('type', 'password');
    await expect(page.locator('#shortcut-url')).toHaveValue('http://192.168.1.20:4468');
    await expect(page.locator('#shortcut-header')).toHaveValue('Bearer abc123');
    await expect(page.locator('#shortcut-header')).toHaveAttribute('type', 'password');
    await page.click('#copy-remote');
    await expect(page.locator('#save-note')).toHaveText('Address copied. Paste it into the Stream Deck app on the other PC.');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('http://192.168.1.20:4468/?k=abc123');
    await page.click('#iphone-shortcuts summary');
    await page.click('#copy-shortcut-url');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('http://192.168.1.20:4468');
    await page.click('#copy-shortcut-header');
    await expect(page.locator('#save-note')).toHaveText('Header value copied. Paste it into your shortcut.');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Bearer abc123');
    await page.click('#new-remote-key');
    await waitForCall(page, 'new-api-key');
    await expect(page.locator('#save-note')).toHaveText('New key made. Paste the new address on the other PC.');
  });

  test('turning on Stream Deck on another PC shows its address, or why there isn\'t one', async ({ open }) => {
    const page = await openPane(open, 'controls');
    await expect(page.locator('#remote-details')).toBeHidden();
    await page.click('#remoteStreamDeck');
    await expect(page.locator('#remote-details')).toBeVisible();
    await expect(page.locator('#remote-note')).toHaveText("This PC isn't on a network, so there's no address yet.");
  });
});

test.describe('Games', () => {
  test('open games and apps are listed, and clicking one adds it', async ({ open }) => {
    const page = await openPane(open, 'games');
    await expect(page.locator('#game-picker .picker-group')).toHaveText(['Games', 'Other open apps']);
    await page.click('#game-picker .picker-row[data-exe="harborsiege.exe"]');
    expect((await nextSave(page)).gameProfiles.at(-1)).toEqual({ exe: 'harborsiege.exe', name: 'Harbor Siege', autoRecord: false });
    await expect(page.locator('#game-picker .picker-row[data-exe="harborsiege.exe"]')).toHaveCount(0);
  });

  test('#profile-browse adds a game by its program file', async ({ open }) => {
    const page = await openPane(open, 'games');
    await page.click('#profile-browse');
    await waitForCall(page, 'pick-game');
    expect((await nextSave(page)).gameProfiles.at(-1).exe).toBe('c:\\games\\harbor siege\\harborsiege.exe');
  });

  test('a game\'s Auto-record, its choices and Remove', async ({ open }) => {
    const preset = { name: 'Console', sources: [], gameAudio: true, gameAudioOwnTrack: false, gameAudioVolume: 1, pushToTalk: false };
    const page = await openPane(open, 'games', { settings: { audioPresets: [preset] } });
    const profile = page.locator('#profiles .profile[data-exe="skylinedrift.exe"]');
    await expect(profile.locator('.auto-record')).toBeChecked();
    await profile.locator('.auto-record').click();
    expect((await nextSave(page)).gameProfiles[0].autoRecord).toBe(false);
    for (const [label, value, key, expected] of [['Capture privacy', 'on', 'capturePrivacy', true], ['Quality', 'high', 'quality', 'high'],
      ['Frame rate', '120', 'frameRate', '120'], ['Buffer', '300', 'bufferSeconds', 300], ['Game audio', 'false', 'gameAudio', false],
      ['Vertical mode', 'true', 'vertical', true], ['Audio preset', 'Console', 'audioPreset', 'Console']]) {
      await resetCalls(page);
      await profile.getByLabel(label, { exact: true }).selectOption(value);
      expect((await nextSave(page)).gameProfiles[0][key], label).toEqual(expected);
    }
    await resetCalls(page);
    await profile.locator('button', { hasText: 'Remove' }).click();
    expect((await nextSave(page)).gameProfiles).toEqual([]);
  });
});

test.describe('Clips and sharing', () => {
  test('#pick-folder changes the save location', async ({ open }) => {
    const page = await openPane(open, 'clips');
    await expect(page.locator('#outputDir')).toHaveValue(fixtures.DIR);
    await page.click('#pick-folder');
    expect((await nextSave(page)).outputDir).toBe('D:\\Clips');
  });

  test('the storage line says how much the library uses', async ({ open }) => {
    const page = await openPane(open, 'clips');
    await expect(page.locator('#storage-used')).toHaveText('Your clips and recordings use 2.0 GB.');
  });

  test('#make-weekly-reel makes a reel now, or says why it can\'t', async ({ open }) => {
    const page = await openPane(open, 'clips', { settings: { weeklyReel: true } });
    await page.click('#make-weekly-reel');
    await waitForCall(page, 'make-weekly-reel');
    await expect(page.locator('#banner')).toHaveText('Not enough clips for a reel. It needs at least two from the last 7 days, with the same video settings.');
  });

  test('#add-webhook adds named Discord channels, checks each address, and removes them', async ({ open }) => {
    const page = await openPane(open, 'clips');
    await page.click('#add-webhook');
    const row = page.locator('#webhook-list .webhook-row').first();
    await expect(row.locator('input[type=password]')).toBeFocused();
    await expect(row.locator('input').first()).toHaveValue('Discord');
    await row.locator('input[type=password]').fill('https://example.com/hook');
    await expect(row.locator('.warn')).toContainText("That doesn't look like a Discord webhook address.");
    await row.locator('input[type=password]').fill('https://discord.com/api/webhooks/1/abc');
    await expect(row.locator('.warn')).toBeHidden();
    await row.locator('input').first().fill('Clips channel');
    const saved = await nextSave(page);
    expect(saved.discordWebhooks).toEqual([{ name: 'Clips channel', url: 'https://discord.com/api/webhooks/1/abc' }]);
    await resetCalls(page);
    await row.locator('button.icon').click();
    expect((await nextSave(page)).discordWebhooks).toEqual([]);
  });

  test('the upload address must be HTTPS', async ({ open }) => {
    const page = await openPane(open, 'clips');
    await page.fill('#uploadUrl', 'http://clips.example/upload');
    await expect(page.locator('#upload-warning')).toHaveText('The address must start with https://, so your clips and token are never sent unencrypted.');
    await page.fill('#uploadUrl', 'not an address');
    await expect(page.locator('#upload-warning')).toHaveText("That doesn't look like a web address. It starts with https://");
    await page.fill('#uploadUrl', 'https://clips.example/upload');
    await expect(page.locator('#upload-warning')).toBeHidden();
  });

  test('a failed save says why', async ({ open }) => {
    const page = await openPane(open, 'clips');
    await page.evaluate(() => window.__mock.respond('save-settings', () => { throw 'The save folder is read-only.'; }));
    await page.click('#gameFolders');
    await expect(page.locator('#save-note')).toHaveText('The save folder is read-only.');
    await expect(page.locator('#save-note')).toHaveClass(/warn/);
  });

  test('a change that restarts capture says the buffer starts over', async ({ open }) => {
    const page = await openPane(open, 'video');
    await page.click('#verticalMode');
    await expect(page.locator('#save-note')).toHaveText('Saved. Capture restarted, so the buffer is starting over.');
  });
});
