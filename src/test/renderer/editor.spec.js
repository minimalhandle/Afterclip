// The editor: its clip list, timeline, trim handles, playback, splitting, segment speed and hold, track volumes,
// drafts and saving. Video plays for real (a generated six-second clip), so play and seek are checked too.
const { test, expect, waitForCall, callsTo, resetCalls, emit, fixtures } = require('./helpers');

const clips = fixtures.state().media.filter((m) => m.kind !== 'screenshot' && !m.archived);
const openWith = (open, files = [clips[0].file, clips[2].file], changes = {}) => open('editor', { editorFiles: files, ...changes });
const loaded = (page) => page.waitForFunction(() => document.getElementById('video').readyState >= 2, null, { timeout: 15000 });

test('the clip list shows every video, with search and pages', async ({ open }) => {
  const page = await openWith(open, []);
  await expect(page.locator('#library .lib-item')).toHaveCount(clips.length + 1);
  await expect(page.locator('#player-empty')).toBeVisible();
  await expect(page.locator('#segments')).toHaveText("Clips you add appear here, in the order they'll play.");
  await page.fill('#editor-search', 'harbor');
  await expect(page.locator('#library .lib-item')).toHaveCount(2);
  await expect(page.locator('#library .lib-item .item-title').first()).toHaveText('Harbor Siege');
});

test('#editor-prev and #editor-next page through a long list', async ({ open }) => {
  const base = clips[1];
  const media = Array.from({ length: 50 }, (_, i) => ({ ...base, file: `${base.file}${i}.mp4`, name: `${base.name}${i}.mp4`, mtime: base.mtime - i }));
  const page = await open('editor', { media });
  await expect(page.locator('#editor-range')).toHaveText('1–40 of 50');
  await page.click('#editor-next');
  await expect(page.locator('#editor-range')).toHaveText('41–50 of 50');
  await expect(page.locator('#editor-next')).toBeDisabled();
  await page.click('#editor-prev');
  await expect(page.locator('#editor-range')).toHaveText('1–40 of 50');
});

test('clicking a clip in the list adds it to the timeline', async ({ open }) => {
  const page = await openWith(open, []);
  await page.locator('#library .lib-item').nth(1).click();
  await expect(page.locator('#segments .segment')).toHaveCount(1);
  await expect(page.locator('#export')).toHaveText('Save video');
  await expect(page.locator('#mixer .mixer-track')).toHaveCount(2);
  await loaded(page);
});

test('clips opened from the panel arrive in order, and more can be sent while open', async ({ open }) => {
  const page = await openWith(open);
  await expect(page.locator('#segments .segment')).toHaveCount(2);
  await expect(page.locator('#export')).toHaveText('Merge and save');
  await expect(page.locator('#total')).toHaveText('0:12');
  await page.evaluate((f) => { window.__mock.state.editorFiles = [f]; }, clips[3].file);
  await emit(page, 'editor-files', null);
  await expect(page.locator('#segments .segment')).toHaveCount(3);
});

test('a saved clip from the panel refreshes the clip list', async ({ open }) => {
  const page = await openWith(open, []);
  await resetCalls(page);
  await emit(page, 'feedback', { kind: 'clip', ok: true });
  await waitForCall(page, 'media-page');
});

test('a segment\'s ‹, › and × buttons reorder and remove it, and a click selects it', async ({ open }) => {
  const page = await openWith(open);
  const names = () => page.locator('#segments .segment').evaluateAll((cards) => cards.map((c) => c.title));
  const [first, second] = await names();
  await page.locator('#segments .segment').nth(1).locator('button[title="Move earlier"]').click();
  expect(await names()).toEqual([second, first]);
  await page.locator('#segments .segment').nth(0).locator('button[title="Move later"]').click();
  expect(await names()).toEqual([first, second]);
  await page.locator('#segments .segment').nth(1).click();
  await expect(page.locator('#segments .segment').nth(1)).toHaveClass(/current/);
  await page.locator('#segments .segment').nth(1).locator('button[title="Remove"]').click();
  await expect(page.locator('#segments .segment')).toHaveCount(1);
  await expect(page.locator('#segments .segment')).toHaveClass(/current/);
});

test('segments can be dragged into a new order', async ({ open }) => {
  const page = await openWith(open);
  const [first, second] = await page.locator('#segments .segment').evaluateAll((cards) => cards.map((c) => c.title));
  await page.locator('#segments .segment').nth(1).dragTo(page.locator('#segments .segment').nth(0));
  await expect.poll(() => page.locator('#segments .segment').evaluateAll((cards) => cards.map((c) => c.title))).toEqual([second, first]);
});

test('#play plays the trimmed part and #play-all plays every segment', async ({ open }) => {
  const page = await openWith(open);
  await loaded(page);
  await page.click('#play');
  await expect(page.locator('#play')).toHaveText('Pause');
  await expect.poll(() => page.evaluate(() => document.getElementById('video').currentTime)).toBeGreaterThan(0.3);
  await page.click('#play');
  await expect(page.locator('#play')).toHaveText('Play');
  await page.click('#play-all');
  await expect.poll(() => page.evaluate(() => playingAll && !document.getElementById('video').paused)).toBe(true);
});

test('#handle-start, #handle-end, #set-start, #set-end and the trim bar trim a segment', async ({ open }) => {
  const page = await openWith(open);
  await loaded(page);
  const bar = await page.locator('#trim').boundingBox();
  await page.locator('#handle-start').focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowRight');
  await expect.poll(() => page.evaluate(() => current().start)).toBeCloseTo(1, 5);
  await page.locator('#handle-end').hover();
  await page.mouse.down();
  await page.mouse.move(bar.x + bar.width * 0.75, bar.y + bar.height / 2);
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => current().end)).toBeCloseTo(4.5, 1);
  await page.mouse.click(bar.x + bar.width * 0.5, bar.y + bar.height / 2);
  await expect.poll(() => page.evaluate(() => document.getElementById('video').currentTime)).toBeCloseTo(3, 1);
  await page.click('#set-start');
  await expect.poll(() => page.evaluate(() => current().start)).toBeCloseTo(3, 1);
  await page.evaluate(() => { document.getElementById('video').currentTime = 4; });
  await page.click('#set-end');
  await expect.poll(() => page.evaluate(() => current().end)).toBeCloseTo(4, 1);
  await expect(page.locator('#segments .segment.current span').first()).toHaveText('0:01.0');
});

test('#loudest jumps to the loudest moment, drawn under the trim bar', async ({ open }) => {
  const page = await openWith(open);
  await loaded(page);
  await expect(page.locator('#loudest')).toBeEnabled();
  await page.click('#loudest');
  const at = await page.evaluate(() => document.getElementById('video').currentTime);
  expect(at).toBeGreaterThan(0);
  const drawn = await page.locator('#wave').evaluate((c) => c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 === 3 && v > 0));
  expect(drawn, 'the loudness is drawn').toBe(true);
});

test('#split-segment splits at the playhead, or says how far from the ends it must be', async ({ open }) => {
  const page = await openWith(open, [clips[0].file]);
  await loaded(page);
  await page.click('#split-segment');
  await expect(page.locator('#message')).toHaveText('Move the playhead at least half a second from either end.');
  await page.evaluate(() => { document.getElementById('video').currentTime = 2.5; });
  await page.click('#split-segment');
  await expect(page.locator('#segments .segment')).toHaveCount(2);
  expect(await page.evaluate(() => segments.map((s) => [s.start, s.end]))).toEqual([[0, 2.5], [2.5, 6]]);
});

test('#segment-speed and #segment-freeze change one segment\'s speed and hold', async ({ open }) => {
  const page = await openWith(open, [clips[0].file]);
  await loaded(page);
  await page.selectOption('#segment-speed', '0.5');
  await expect(page.locator('#total')).toHaveText('0:12');
  await page.fill('#segment-freeze', '20');
  await page.dispatchEvent('#segment-freeze', 'change');
  await expect(page.locator('#segment-freeze'), 'the hold is at most 10 seconds').toHaveValue('10');
  await expect(page.locator('#total')).toHaveText('0:22');
});

test('#precise, #exact-start and #exact-end set exact cut times', async ({ open }) => {
  const page = await openWith(open, [clips[0].file]);
  await loaded(page);
  await expect(page.locator('#precise-times')).toBeHidden();
  await page.check('#precise');
  await expect(page.locator('#precise-times')).toBeVisible();
  await page.fill('#exact-start', '1.234');
  await page.dispatchEvent('#exact-start', 'change');
  await page.fill('#exact-end', '1.240');
  await page.dispatchEvent('#exact-end', 'change');
  expect(await page.evaluate(() => [current().start, current().end])).toEqual([1.234, 1.24]);
});

test('a track\'s volume slider sets its gain, and Off removes it', async ({ open }) => {
  const page = await openWith(open, [clips[0].file]);
  const second = page.locator('#mixer .mixer-track').nth(1);
  await second.locator('input').evaluate((e) => { e.value = '0'; e.dispatchEvent(new Event('input')); });
  await expect(second.locator('output')).toHaveText('Off');
  await page.click('#export');
  expect((await waitForCall(page, 'export-edit')).gains).toEqual([1, 0]);
});

test('#export saves the edit, with an untouched end kept whole, and says where', async ({ open }) => {
  const page = await openWith(open);
  await page.click('#export');
  const edit = await waitForCall(page, 'export-edit');
  expect(edit).toEqual({ segments: [{ file: clips[0].file, start: 0, end: -1, speed: 1, freeze: 0 }, { file: clips[2].file, start: 0, end: -1, speed: 1, freeze: 0 }], gains: [1, 1], precise: false });
  await expect(page.locator('#message')).toHaveText('Saved Edit_2026-12-07_12-30-00.mp4 to your clips.');
  await page.evaluate(() => window.__mock.respond('export-edit', () => { throw 'The clips have different video settings.'; }));
  await page.click('#export');
  await expect(page.locator('#message')).toHaveText('The clips have different video settings.');
  await expect(page.locator('#message')).toHaveClass(/warn/);
});

test('#save-draft and #load-draft keep the timeline for later', async ({ open }) => {
  const page = await openWith(open);
  await page.click('#load-draft');
  await expect(page.locator('#message')).toHaveText('There is no saved timeline draft.');
  await page.evaluate(() => { segments[0].start = 1.5; gains[0] = 0.5; });
  await page.click('#save-draft');
  await expect(page.locator('#message')).toHaveText('Timeline draft saved.');
  const draft = (await callsTo(page, 'save-timeline-draft'))[0];
  expect(draft.segments[0].start).toBe(1.5);
  await page.locator('#segments .segment').nth(0).locator('button[title="Remove"]').click();
  await page.click('#load-draft');
  await expect(page.locator('#message')).toHaveText('Timeline draft loaded.');
  await expect(page.locator('#segments .segment')).toHaveCount(2);
  expect(await page.evaluate(() => [segments[0].start, gains[0]])).toEqual([1.5, 0.5]);
});

test('a draft with a missing clip loads the rest and says so', async ({ open }) => {
  const page = await openWith(open, [], { timelineDraft: { segments: [{ file: clips[0].file, start: 0, end: 3 }, { file: 'C:\\gone.mp4', start: 0, end: 2 }], gains: [1], precise: false } });
  await page.evaluate(() => {
    const real = window.__mock.state;
    window.__mock.respond('thumbnail', (file) => (file === 'C:\\gone.mp4' ? null : { url: real.assets.thumbnail, duration: 6 }));
  });
  await page.click('#load-draft');
  await expect(page.locator('#message')).toHaveText('Timeline draft loaded. 1 unavailable clip was skipped.');
});
