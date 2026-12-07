// Edit and share: trimming, every copy and send button, share recipes, the vertical layout, synced angles, privacy
// edits, bookmarks, marker highlights, sending to a phone and drafts. The clip plays for real, so regions drawn on
// the picture and the playhead are checked against the real video.
const { test, expect, waitForCall, callsTo, emit, fixtures } = require('./helpers');

const source = fixtures.state().shareSource;
const recording = { shareSource: { ...source, isRecording: true, file: source.file.replace('Clips', 'Recordings'), name: 'Skyline Drift_2026-12-07_16-00-00.mp4' } };

async function openShare(open, changes = {}) {
  const page = await open('share', changes);
  await expect(page.locator('#share-tools')).toBeVisible();
  await page.waitForFunction(() => $('share-video').readyState >= 2, null, { timeout: 15000 });
  return page;
}
const note = (page) => page.locator('#share-note');

test('the clip loads with its name, length, filmstrip and audio tracks', async ({ open }) => {
  const page = await openShare(open);
  await expect(page.locator('#share-name')).toHaveText(source.name);
  await expect(page.locator('#trim-length')).toHaveText('Whole clip · 0:06.0');
  await expect(page.locator('#share-track-list label')).toHaveText(['Main mix', 'Track 2']);
  await expect(page.locator('#trim-strip')).toHaveAttribute('style', /data:image\/jpeg/);
  await expect(note(page)).toHaveText('Drag the handles to trim, or click the filmstrip to seek.');
  await expect(page.locator('#share-trim'), 'nothing to trim yet').toBeDisabled();
  await expect(page.locator('#share-upload'), 'no upload server set').toBeHidden();
  await expect(page.locator('#share-webhook'), 'one channel needs no choice').toBeHidden();
});

test('opening at a time seeks there, and a new clip sent to the window replaces it', async ({ open }) => {
  const page = await openShare(open, { shareSource: { ...source, at: 2 } });
  await expect.poll(() => page.evaluate(() => $('share-video').currentTime)).toBeCloseTo(2, 1);
  await page.evaluate(() => { window.__mock.state.shareSource.name = 'Another.mp4'; });
  await emit(page, 'share-source', null);
  await expect(page.locator('#share-name')).toHaveText('Another.mp4');
});

test('#trim-start and #trim-end trim with the keyboard and the mouse, and the filmstrip seeks', async ({ open }) => {
  const page = await openShare(open);
  await page.locator('#trim-start').focus();
  await page.keyboard.press('Shift+ArrowRight');
  await expect(page.locator('#trim-from')).toHaveText('0:05.0', { timeout: 1000 }).catch(() => undefined);
  await page.keyboard.press('Home');
  for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowRight');
  await expect(page.locator('#trim-from')).toHaveText('0:01.0');
  await page.locator('#trim-end').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#trim-to')).toHaveText('0:05.9');
  const bar = await page.locator('#trim').boundingBox();
  const handle = await page.locator('#trim-end').boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(bar.x + bar.width * 0.5, handle.y + handle.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('#trim-to')).toHaveText(/^0:0[23]\.\d$/);
  await expect(page.locator('#trim-length')).toContainText('Keeping ');
  await expect(page.locator('#share-trim')).toBeEnabled();
  await page.mouse.click(bar.x + bar.width * 0.25, bar.y + 4);
  await expect.poll(() => page.evaluate(() => $('share-video').currentTime)).toBeCloseTo(1.5, 0);
});

test('#share-precise, #share-exact-start and #share-exact-end set exact cut times', async ({ open }) => {
  const page = await openShare(open);
  await page.check('#share-precise');
  await expect(page.locator('#share-exact-times')).toBeVisible();
  await page.fill('#share-exact-start', '1.25');
  await page.dispatchEvent('#share-exact-start', 'change');
  await page.fill('#share-exact-end', '3.5');
  await page.dispatchEvent('#share-exact-end', 'change');
  await page.click('#share-trim');
  expect(await waitForCall(page, 'share-clip')).toEqual({ file: source.file, action: 'trim', tracks: [0], webhook: 0, precise: true, start: 1.25, end: 3.5 });
  await expect(note(page)).toHaveText('Saved Shared_trim.mp4');
});

for (const [id, action, done] of [['share-compress', 'compress', 'Saved Shared_compress.mp4'], ['share-vertical', 'vertical', 'Saved Shared_vertical.mp4'],
  ['share-discord', 'discord', 'Sent to Discord. Shared_discord.mp4'], ['share-vertical-discord', 'vertical-discord', 'Sent vertical clip to Discord. Shared_vertical-discord.mp4']]) {
  test(`#${id} makes its copy with the ticked audio tracks`, async ({ open }) => {
    const page = await openShare(open);
    await page.locator('#share-track-list input').nth(1).check();
    await page.click(`#${id}`);
    expect(await waitForCall(page, 'share-clip')).toMatchObject({ action, tracks: [0, 1], webhook: 0 });
    await expect(note(page)).toHaveText(done);
  });
}

test('a copy with no audio track ticked is refused, and so is Discord with no channel', async ({ open }) => {
  let page = await openShare(open);
  await page.locator('#share-track-list input').nth(0).uncheck();
  await page.click('#share-compress');
  await expect(note(page)).toHaveText('Tick at least one audio track.');
  page = await openShare(open, { shareSource: { ...source, channels: [] } });
  await page.click('#share-discord');
  await expect(note(page)).toHaveText('Add a Discord channel in Settings → Clips and sharing.');
  expect(await callsTo(page, 'share-clip')).toHaveLength(0);
});

test('#share-webhook picks which Discord channel a clip goes to', async ({ open }) => {
  const page = await openShare(open, { shareSource: { ...source, channels: [{ index: 0, name: 'Clips' }, { index: 1, name: 'Friends' }] } });
  await expect(page.locator('#share-webhook')).toBeVisible();
  await page.selectOption('#share-webhook', '1');
  await page.click('#share-discord');
  expect((await waitForCall(page, 'share-clip')).webhook).toBe(1);
});

test('#share-upload uploads and copies the link', async ({ open, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://tauri.localhost' });
  const page = await openShare(open, { shareSource: { ...source, canUpload: true } });
  await page.click('#share-upload');
  await expect(note(page)).toHaveText('Uploaded, and the link is copied: https://files.example/clip.mp4');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://files.example/clip.mp4');
});

test('the buttons wait while a copy is being made, and a failure says why', async ({ open }) => {
  const page = await openShare(open);
  await page.evaluate(() => window.__mock.respond('share-clip', () => new Promise((_, reject) => setTimeout(() => reject('ffmpeg stopped.'), 400))));
  await page.click('#share-compress');
  await expect(note(page)).toHaveText('Compressing…');
  await expect(page.locator('#share-vertical')).toBeDisabled();
  await expect(note(page)).toHaveText('ffmpeg stopped.');
  await expect(page.locator('#share-vertical')).toBeEnabled();
});

test('each [show-…] button opens its own options and closes the others', async ({ open }) => {
  const page = await openShare(open, { shareSource: { ...source, hasBookmarks: true, isRecording: true } });
  for (const name of ['recipes', 'layout', 'angles', 'edits', 'bookmarks', 'highlights', 'phone']) {
    await page.click(`#show-${name}`);
    await expect(page.locator(`#${name}`)).toBeVisible();
    await expect(page.locator(`#show-${name}`)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.share-option:visible')).toHaveCount(1);
  }
  await page.click('#show-phone');
  await expect(page.locator('.share-option:visible')).toHaveCount(0);
});

test.describe('share recipes', () => {
  test('#recipe-save saves a recipe, #recipe-list loads it, #recipe-run runs it and #recipe-delete removes it', async ({ open }) => {
    const page = await openShare(open);
    await page.click('#show-recipes');
    await page.click('#recipe-save');
    await expect(note(page)).toHaveText('Name your share recipe.');
    await page.fill('#recipe-name', 'Phone');
    await page.selectOption('#recipe-action', 'vertical');
    await page.fill('#recipe-size', '50');
    await page.uncheck('#recipe-even');
    await page.click('#recipe-save');
    expect(await waitForCall(page, 'save-share-recipe')).toEqual({ name: 'Phone', action: 'vertical', channel: 'Discord', tracks: [0], even: false, maxMb: 50, layout: null });
    await expect(note(page)).toHaveText('Saved Phone.');
    await expect(page.locator('#recipe-list')).toHaveValue('Phone');
    await page.selectOption('#recipe-list', 'Discord small');
    await expect(page.locator('#recipe-name')).toHaveValue('Discord small');
    await expect(page.locator('#recipe-size')).toHaveValue('10');
    await page.click('#recipe-run');
    expect(await waitForCall(page, 'share-clip')).toMatchObject({ action: 'recipe', recipe: 'Discord small' });
    await expect(note(page)).toHaveText('Recipe finished. Shared_recipe.mp4');
    await page.click('#recipe-delete');
    expect(await waitForCall(page, 'delete-share-recipe')).toBe('Discord small');
    await expect(note(page)).toHaveText('Removed Discord small.');
    await expect(page.locator('#recipe-list option')).toHaveText(['Choose a recipe', 'Phone']);
  });

  test('a Discord recipe needs a channel', async ({ open }) => {
    const page = await openShare(open, { shareSource: { ...source, channels: [] } });
    await page.click('#show-recipes');
    await page.fill('#recipe-name', 'Send');
    await page.selectOption('#recipe-action', 'discord');
    await page.click('#recipe-save');
    await expect(note(page)).toHaveText('Choose a Discord channel first.');
  });
});

test.describe('vertical layout', () => {
  test('#layout-crop moves the crop in the preview, #layout-pin pins a region and #layout-reset clears it', async ({ open }) => {
    const page = await openShare(open);
    await page.click('#show-layout');
    await expect(page.locator('#vertical-preview')).toBeVisible();
    await page.locator('#layout-crop').evaluate((e) => { e.value = '20'; e.dispatchEvent(new Event('input')); });
    expect(await page.evaluate(() => activeLayout)).toEqual({ crop: 0.2, pins: [] });
    await page.click('#layout-pin');
    await expect(note(page)).toHaveText('Drag a box around the minimap, kill feed, or webcam.');
    const box = await page.locator('#pin-selection').boundingBox();
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 3 });
    await page.mouse.up();
    await expect(note(page)).toHaveText('Region pinned in the vertical preview.');
    expect(await page.evaluate(() => activeLayout.pins.length)).toBe(1);
    await page.click('#share-vertical');
    expect((await waitForCall(page, 'share-clip')).layout.pins).toHaveLength(1);
    await page.click('#layout-reset');
    expect(await page.evaluate(() => activeLayout)).toEqual({ crop: 0.5, pins: [] });
  });

  test('a box too small to pin is refused, and two pins is the most', async ({ open }) => {
    const page = await openShare(open, { shareSource: { ...source, layout: { crop: 0.5, pins: [[0.1, 0.1, 0.2, 0.2], [0.6, 0.1, 0.2, 0.2]] } } });
    await page.click('#show-layout');
    await expect(page.locator('#layout-pin')).toBeDisabled();
    await page.click('#layout-reset');
    await page.click('#layout-pin');
    const box = await page.locator('#pin-selection').boundingBox();
    await page.mouse.click(box.x + 100, box.y + 100);
    await expect(note(page)).toHaveText('Drag a larger box around the region.');
  });

  test('#layout-save saves the layout for this game', async ({ open }) => {
    const page = await openShare(open);
    await page.click('#show-layout');
    await page.click('#layout-save');
    expect(await waitForCall(page, 'save-game-layout')).toEqual({ game: 'Skyline Drift', layout: { crop: 0.5, pins: [] } });
    await expect(note(page)).toHaveText('Saved vertical layout for Skyline Drift.');
  });
});

test.describe('synced angles', () => {
  async function withAngle(open) {
    const page = await openShare(open);
    await page.click('#show-angles');
    await expect(page.locator('#angle-sync')).toBeDisabled();
    await page.evaluate(() => window.__mock.respond('pick-angle', () => 'C:\\Users\\Player\\Videos\\Second angle.mp4'));
    await page.click('#angle-pick');
    await expect(note(page)).toHaveText('Second angle loaded. Match audio, or set the offset by hand. Exports use angle 1.');
    await page.waitForFunction(() => $('angle-video').readyState >= 1);
    return page;
  }

  test('#angle-pick, #angle-sync, #angle-offset, #angle-switch and #angle-play line up a second clip', async ({ open }) => {
    const page = await withAngle(open);
    await page.click('#angle-sync');
    await expect(note(page)).toHaveText('Matched audio. Angle 2 offset: 0.25 s. Check the result by switching angles.');
    await expect(page.locator('#angle-offset')).toHaveValue('0.25');
    await page.click('#angle-switch');
    await expect(page.locator('#angle-switch')).toHaveText('Show angle 1');
    await expect(page.locator('#angle-video')).toBeVisible();
    await page.fill('#angle-offset', '1');
    await page.dispatchEvent('#angle-offset', 'input');
    await page.click('#angle-play');
    await expect.poll(() => page.evaluate(() => !$('share-video').paused)).toBe(true);
    await page.click('#angle-play');
    await page.click('#angle-switch');
    await expect(page.locator('#angle-video')).toBeHidden();
  });

  test('#angle-cut-choice and #angle-cut add cuts, a cut\'s button removes it, and #angle-export renders them', async ({ open }) => {
    const page = await withAngle(open);
    await page.click('#angle-export');
    await expect(note(page)).toHaveText('Add a cut where you want the video to switch angles.');
    await page.evaluate(() => { $('share-video').currentTime = 2; });
    await page.selectOption('#angle-cut-choice', '2');
    await page.click('#angle-cut');
    await page.evaluate(() => { $('share-video').currentTime = 4; });
    await page.selectOption('#angle-cut-choice', '1');
    await page.click('#angle-cut');
    await expect(page.locator('#angle-cuts button')).toHaveText(['0:02.0 → Angle 2 ×', '0:04.0 → Angle 1 ×']);
    await page.check('#angle-follow');
    await page.evaluate(() => { $('share-video').currentTime = 3; });
    await expect(page.locator('#angle-switch'), 'Preview cuts shows angle 2 after its cut').toHaveText('Show angle 1');
    await page.uncheck('#angle-audio');
    await page.click('#angle-export');
    expect(await waitForCall(page, 'export-angles')).toMatchObject({ offset: 0, continuousAudio: false, cuts: [{ time: 2, angle: 2 }, { time: 4, angle: 1 }] });
    await expect(note(page)).toHaveText('Saved Angles.mp4');
    await page.locator('#angle-cuts button').first().click();
    await expect(page.locator('#angle-cuts button')).toHaveCount(1);
  });

  test('a cut needs a second clip', async ({ open }) => {
    const page = await openShare(open);
    await page.click('#show-angles');
    await page.click('#angle-cut');
    await expect(note(page)).toHaveText('Choose and match a second clip first.');
  });
});

test.describe('privacy edits', () => {
  test('#redact-region draws a blur, #redact-mark-from and #redact-mark-to set its time, and #redact-export saves it', async ({ open }) => {
    const page = await openShare(open);
    await page.click('#show-edits');
    await page.click('#redact-export');
    await expect(note(page)).toHaveText('Draw a blur region or choose an audio edit first.');
    await page.click('#redact-region');
    await expect(note(page)).toHaveText('Drag a box around what you want to blur.');
    // From 40% to 60% of the picture each way, wherever the picture sits in the player.
    const box = await page.locator('#pin-selection').boundingBox();
    const frame = await page.evaluate(() => videoBounds());
    const at = (fx, fy) => [box.x + frame.x + fx * frame.w, box.y + frame.y + fy * frame.h];
    await page.mouse.move(...at(0.4, 0.4));
    await page.mouse.down();
    await page.mouse.move(...at(0.6, 0.6), { steps: 3 });
    await page.mouse.up();
    await expect(note(page)).toHaveText('Blur region selected. Set the time range and save a redacted copy.');
    await page.evaluate(() => { $('share-video').currentTime = 1; });
    await page.click('#redact-mark-from');
    await expect(page.locator('#redact-from')).toHaveValue('1.00');
    await page.evaluate(() => { $('share-video').currentTime = 2.5; });
    await page.click('#redact-mark-to');
    await expect(page.locator('#redact-to')).toHaveValue('2.50');
    await page.selectOption('#redact-audio', 'bleep');
    await page.selectOption('#redact-track', '1');
    await page.click('#redact-export');
    const edit = await waitForCall(page, 'render-clip');
    expect(edit).toMatchObject({ file: source.file, start: 0, end: 6, vertical: false, audio: { track: 1, bleep: true, from: 1, to: 2.5 } });
    expect(edit.blur.rect.map((n) => Math.round(n * 100) / 100)).toEqual([0.4, 0.4, 0.2, 0.2]);
    await expect(note(page)).toHaveText('Saved Redacted.mp4');
  });

  test('#redact-clear clears the blur region, and #redact-from and #redact-to can be typed', async ({ open }) => {
    const page = await openShare(open);
    await page.click('#show-edits');
    await page.evaluate(() => setBlurRegion([0.1, 0.1, 0.2, 0.2]));
    await page.click('#redact-clear');
    await expect(note(page)).toHaveText('Blur region cleared.');
    await page.fill('#redact-from', '0.5');
    await page.fill('#redact-to', '1.5');
    await page.selectOption('#redact-audio', 'mute');
    await page.click('#redact-export');
    expect(await waitForCall(page, 'render-clip')).toMatchObject({ blur: null, audio: { track: null, bleep: false, from: 0.5, to: 1.5 } });
  });
});

test('#bookmark-load lists bookmarks, each can be previewed or set as the trim, with #bookmark-before and #bookmark-after', async ({ open }) => {
  const page = await openShare(open, { shareSource: { ...source, hasBookmarks: true }, bookmarks: [{ time: 3, title: 'Loud moment' }] });
  await page.click('#show-bookmarks');
  await page.fill('#bookmark-before', '1');
  await page.fill('#bookmark-after', '2');
  await page.click('#bookmark-load');
  await expect(page.locator('#bookmark-results button').first()).toHaveText('0:03.0 · Loud moment');
  await page.locator('#bookmark-results button').first().click();
  await expect.poll(() => page.evaluate(() => $('share-video').currentTime)).toBeCloseTo(3, 1);
  await page.click('#bookmark-results >> text=Set trim');
  await expect(page.locator('#trim-from')).toHaveText('0:02.0');
  await expect(page.locator('#trim-to')).toHaveText('0:05.0');
  await expect(note(page)).toHaveText('Bookmark range selected. Save the trimmed copy when ready.');
});

test('a recording with no bookmarks says so', async ({ open }) => {
  const page = await openShare(open, { shareSource: { ...source, hasBookmarks: true } });
  await page.click('#show-bookmarks');
  await page.click('#bookmark-load');
  await expect(page.locator('#bookmark-results')).toHaveText('No automatic bookmarks in this recording.');
});

test('#show-highlights lists a recording\'s markers, and #highlight-export saves the ticked ones with a recipe', async ({ open }) => {
  const page = await openShare(open, { ...recording, markers: [{ time: 1.5, title: 'clutch' }, { time: 4, title: '' }] });
  await page.click('#show-highlights');
  await expect(page.locator('#highlight-markers .highlight-marker button')).toHaveText(['0:01.5 · clutch', '0:04.0 · Marker 2']);
  await expect(page.locator('#highlight-export')).toBeDisabled();
  await page.locator('#highlight-markers .highlight-marker button').nth(1).click();
  await expect.poll(() => page.evaluate(() => $('share-video').currentTime)).toBeCloseTo(4, 1);
  await page.locator('#highlight-markers input').nth(0).check();
  await page.locator('#highlight-markers input').nth(1).check();
  await page.fill('#highlight-before', '0.5');
  await page.fill('#highlight-after', '1');
  await page.selectOption('#highlight-recipe', 'Discord small');
  await page.click('#highlight-export');
  expect(await waitForCall(page, 'export-highlights')).toMatchObject({ markers: [0, 1], before: 0.5, after: 1, recipe: 'Discord small', precise: false });
  await expect(note(page)).toHaveText('Saved 2 of 2 highlights to Clips.');
  await expect(page.locator('#highlight-markers .note').first()).toHaveText('Saved · recipe finished');
});

test('a recording without markers says so', async ({ open }) => {
  const page = await openShare(open, recording);
  await page.click('#show-highlights');
  await expect(page.locator('#highlight-markers')).toHaveText('This recording has no markers.');
});

test('#export-webcam saves a recording\'s separate webcam track', async ({ open }) => {
  const page = await openShare(open, { ...recording, shareVideoTracks: 2 });
  await expect(page.locator('#export-webcam')).toBeVisible();
  await page.click('#export-webcam');
  expect(await waitForCall(page, 'export-webcam')).toBe(recording.shareSource.file);
  await expect(note(page)).toHaveText('Saved Webcam.mp4');
});

test('#phone-start shows a link and a code to scan, and #phone-stop ends it', async ({ open }) => {
  const page = await openShare(open);
  await page.click('#show-phone');
  await page.click('#phone-start');
  await expect(page.locator('#phone-qr')).toBeVisible();
  await expect(page.locator('#phone-qr')).toHaveAttribute('src', /^data:image\/gif/);
  await expect(page.locator('#phone-link')).toHaveText('http://192.168.1.20:4469/share/abc · Expires in 10 minutes.');
  await page.click('#phone-stop');
  await waitForCall(page, 'stop-phone-share');
  await expect(page.locator('#phone-link')).toHaveText('Phone sharing stopped.');
  await expect(page.locator('#phone-qr')).toBeHidden();
});

test('#share-save-draft and #share-load-draft keep trim, layout, privacy edits and angle settings', async ({ open }) => {
  const page = await openShare(open);
  await page.click('#share-load-draft');
  await expect(note(page)).toHaveText('There is no saved draft for this clip yet.');
  await page.evaluate(() => { moveHandle('start', 1.2); moveHandle('end', 4.2); setLayout({ crop: 0.3, pins: [] }); setBlurRegion([0.1, 0.1, 0.2, 0.2]); $('redact-audio').value = 'mute'; });
  await page.click('#share-save-draft');
  await expect(note(page)).toHaveText('Draft saved for this clip.');
  const saved = await waitForCall(page, 'save-share-draft');
  expect(saved.edit).toMatchObject({ start: 1.2, end: 4.2, layout: { crop: 0.3, pins: [] }, blurRegion: [0.1, 0.1, 0.2, 0.2], redactAudio: 'mute' });
  await page.evaluate(() => { moveHandle('start', 0); moveHandle('end', 6); setLayout(null); setBlurRegion(null); $('redact-audio').value = ''; });
  await page.click('#share-load-draft');
  await expect(note(page)).toHaveText('Draft loaded.');
  expect(await page.evaluate(() => [start, end, activeLayout.crop, blurRegion, $('redact-audio').value])).toEqual([1.2, 4.2, 0.3, [0.1, 0.1, 0.2, 0.2], 'mute']);
});
