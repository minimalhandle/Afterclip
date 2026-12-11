// The clip list on the home panel and in View all: tabs, filters, each clip's buttons and menu, selecting, deleting
// with Undo, overlapping clips, sessions, pages, and searching screenshot text with the bundled recognition model.
const { test, expect, waitForCall, callsTo, resetCalls, fixtures } = require('./helpers');

const item = (page, title, n = 0) => page.locator('#media .item').filter({ has: page.locator('.item-title', { hasText: title }) }).nth(n);

test('a library group can be renamed without renaming its clips', async ({ open }) => {
  const page = await open('panel');
  await page.click('#view-all');
  await page.selectOption('#library-game', 'Skyline Drift');
  await page.click('#rename-source');
  await expect(page.locator('#source-name')).toBeFocused();
  await expect(page.locator('#source-name')).toHaveValue('Skyline Drift');
  await page.click('#cancel-source-name');
  await expect(page.locator('#source-name')).toBeHidden();
  await page.click('#rename-source');
  await page.fill('#source-name', 'Drift: sessions');
  await page.press('#save-source-name', 'Enter');
  expect(await waitForCall(page, 'rename-source')).toEqual({ source: 'Skyline Drift', name: 'Drift: sessions' });
  await expect(page.locator('#library-game')).toHaveValue('Drift sessions');
  await expect(page.locator('#library-game option', { hasText: 'Drift sessions' })).toHaveCount(1);
  await expect(item(page, 'Drift sessions')).toBeVisible();
  expect(await callsTo(page, 'rename-clip')).toHaveLength(0);
});

test.describe('home list', () => {
  test('the tabs switch between clips, recordings and screenshots', async ({ open }) => {
    const page = await open('panel');
    await expect(page.locator('#media .item')).toHaveCount(5);
    await expect(page.locator('#view-all')).toHaveText('View all (6)');
    await page.click('.tab[data-kind="recording"]');
    await expect(page.locator('#media .item')).toHaveCount(1);
    await expect(page.locator('#media .item-sub')).toContainText('1.6 GB');
    await page.click('.tab[data-kind="screenshot"]');
    await expect(page.locator('#media .item')).toHaveCount(1);
    await expect(page.locator('#library-search')).toHaveAttribute('placeholder', 'Search names or text in screenshots');
    await page.click('.tab[data-kind="clip"]');
    await expect(page.locator('.tab[data-kind="clip"]')).toHaveClass(/active/);
  });

  test('each clip shows its game, age, size and tags, and loads a thumbnail', async ({ open }) => {
    const page = await open('panel');
    const first = page.locator('#media .item').first();
    await expect(first.locator('.item-title')).toHaveText('Skyline Drift');
    await expect(first.locator('.item-sub')).toHaveText('18 min ago · 48 MB · #funny');
    await expect(first.locator('.thumb img')).toHaveAttribute('src', /^data:image\/jpeg/);
    await expect(first.locator('.length')).toHaveText('0:06');
    await expect(item(page, 'Desktop')).toBeVisible();
  });

  test('an empty tab says how to make the first one', async ({ open }) => {
    const page = await open('panel', { media: [] });
    await expect(page.locator('#empty')).toHaveText('No clips yet. Save your first moment with the button above or a hotkey.');
    await page.click('.tab[data-kind="recording"]');
    await expect(page.locator('#empty')).toHaveText('No recordings yet. Press Record to capture a full session.');
  });

  test('clicking a thumbnail opens the clip', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item .thumb').first().click();
    expect(await waitForCall(page, 'open')).toMatch(/17-41-12_30s\.mp4$/);
  });

  test('moving across a thumbnail scrubs through its filmstrip', async ({ open }) => {
    const page = await open('panel');
    const thumb = page.locator('#media .item .thumb').first();
    await thumb.hover();
    await waitForCall(page, 'preview-strip');
    const box = await thumb.boundingBox();
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height / 2);
    await expect(thumb.locator('.scrub')).toBeVisible();
    await expect.poll(() => thumb.locator('.scrub').evaluate((e) => e.style.backgroundPositionX)).toBe('100%');
    await page.mouse.move(0, 0);
    await expect(thumb.locator('.scrub')).toHaveCount(0);
  });

  test('dragging a clip hands it to Windows to drop into another app', async ({ open }) => {
    const page = await open('panel');
    const box = await page.locator('#media .item .item-text').first().boundingBox();
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 40, box.y + 30);
    await page.mouse.up();
    expect(await waitForCall(page, 'start-drag')).toMatch(/17-41-12_30s\.mp4$/);
  });

  test('the star adds and removes a favourite', async ({ open }) => {
    const page = await open('panel');
    const star = item(page, 'Harbor Siege').locator('.star');
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    await star.click();
    expect(await waitForCall(page, 'set-favourite')).toMatchObject({ on: true });
    await expect(item(page, 'Harbor Siege').locator('.star')).toHaveAttribute('aria-pressed', 'true');
  });

  test('#open-studio opens Tools', async ({ open }) => {
    const page = await open('panel');
    await page.click('#open-studio');
    await waitForCall(page, 'open-studio');
  });
});

test.describe('clip menu', () => {
  test('the ⋯ button and a right-click open the same menu, and a click elsewhere closes it', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item .more').first().click();
    await expect(page.locator('.menu button')).toHaveText(['Edit and share', 'Rename', 'Tags', 'Show in folder', 'Delete']);
    await page.click('#summary');
    await expect(page.locator('.menu')).toHaveCount(0);
    await page.locator('#media .item .item-text').nth(1).click({ button: 'right' });
    await expect(page.locator('.menu')).toHaveCount(1);
    await page.locator('#media .item .more').nth(1).click();
    await expect(page.locator('.menu'), 'the ⋯ button closes an open menu').toHaveCount(0);
  });

  test('Edit and share opens the clip in Edit and share', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item .more').first().click();
    await page.click('.menu >> text=Edit and share');
    expect(await waitForCall(page, 'open-share')).toMatchObject({ game: 'Skyline Drift', at: 0 });
  });

  test('Rename renames with Enter, and Escape leaves it', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item .more').first().click();
    await page.click('.menu >> text=Rename');
    const field = page.locator('.rename-field');
    await expect(field).toBeFocused();
    await field.fill('Huge jump');
    await field.press('Enter');
    expect(await waitForCall(page, 'rename-clip')).toMatchObject({ name: 'Huge jump', game: 'Skyline Drift' });
    await expect(page.locator('#media .item-title', { hasText: 'Huge jump' })).toBeVisible();
    await page.locator('#media .item .more').first().click();
    await page.click('.menu >> text=Rename');
    await page.locator('.rename-field').press('Escape');
    await expect(page.locator('.rename-field')).toHaveCount(0);
    expect(await callsTo(page, 'rename-clip')).toHaveLength(1);
  });

  test('Tags sets tags from a comma-separated list', async ({ open }) => {
    const page = await open('panel');
    await item(page, 'Harbor Siege').locator('.more').click();
    await page.click('.menu >> text=Tags');
    await page.locator('.rename-field').fill('clutch, win ,');
    await page.locator('.rename-field').press('Enter');
    expect((await waitForCall(page, 'set-tags')).tags).toEqual(['clutch', 'win']);
    await expect(item(page, 'Harbor Siege').locator('.item-sub')).toContainText('#clutch #win');
  });

  test('Show in folder shows the file in File Explorer', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item .more').first().click();
    await page.click('.menu >> text=Show in folder');
    await waitForCall(page, 'reveal');
  });

  test('Delete moves a clip to the Recycle Bin, and Undo puts it back', async ({ open }) => {
    const page = await open('panel');
    await item(page, 'Desktop').locator('.more').click();
    await page.click('.menu >> text=Delete');
    await waitForCall(page, 'trash');
    await expect(page.locator('#banner')).toContainText('Moved to the Recycle Bin');
    await expect(item(page, 'Desktop')).toHaveCount(0);
    await page.click('#banner .banner-action');
    expect(await waitForCall(page, 'restore')).toHaveLength(1);
    await expect(page.locator('#banner')).toHaveText('Put back');
    await expect(item(page, 'Desktop')).toHaveCount(1);
  });

  test('a delete that fails says why', async ({ open }) => {
    const page = await open('panel');
    await page.evaluate(() => window.__mock.respond('trash', () => { throw 'It is open in another app.'; }));
    await page.locator('#media .item .more').first().click();
    await page.click('.menu >> text=Delete');
    await expect(page.locator('#banner')).toHaveText('It is open in another app.');
  });

  test('an archived clip offers Bring back to this PC, Show in archive folder and Tags', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    const archived = item(page, 'Moonlit Kart');
    await expect(archived.locator('.item-sub')).toContainText('Archived · ');
    await expect(archived.locator('input[type=checkbox]')).toBeDisabled();
    await archived.locator('.more').click();
    await expect(page.locator('.menu button')).toHaveText(['Bring back to this PC', 'Show in archive folder', 'Tags']);
    await page.click('.menu >> text=Show in archive folder');
    await waitForCall(page, 'reveal');
    await archived.locator('.more').click();
    await page.click('.menu >> text=Bring back to this PC');
    await waitForCall(page, 'bring-media-back');
    await expect(page.locator('#banner')).toHaveText('Back on this PC.');
    await expect(item(page, 'Moonlit Kart').locator('.item-sub')).not.toContainText('Archived');
  });

  test('a clip on an offline archive drive says so', async ({ open }) => {
    const media = fixtures.state().media.map((m) => (m.archived ? { ...m, available: false } : m));
    const page = await open('panel', { media });
    await page.click('#view-all');
    const offline = item(page, 'Moonlit Kart');
    await expect(offline.locator('.item-sub')).toContainText('Archive offline · ');
    await expect(offline.locator('.thumb')).toBeDisabled();
    await offline.locator('.more').click();
    await page.click('.menu >> text=Archive drive is offline');
    await expect(page.locator('#banner')).toHaveText('Connect the archive drive to access this file.');
  });
});

test.describe('selection', () => {
  test('selecting shows the selection bar, and #clear-selected clears it', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item input[type=checkbox]').nth(0).check();
    await page.locator('#media .item input[type=checkbox]').nth(1).check();
    await expect(page.locator('#selection-count')).toHaveText('2 selected');
    await page.click('#clear-selected');
    await expect(page.locator('#selection')).toBeHidden();
  });

  test('#merge-selected opens the selected clips in the editor, oldest first', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item input[type=checkbox]').nth(0).check();
    await page.locator('#media .item input[type=checkbox]').nth(2).check();
    await page.click('#merge-selected');
    const files = await waitForCall(page, 'open-editor');
    expect(files.map((f) => f.split('\\').pop())).toEqual(['Harbor Siege_2026-12-07_15-02-03_30s.mp4', 'Skyline Drift_2026-12-07_17-41-12_30s.mp4']);
    await expect(page.locator('#selection')).toBeHidden();
  });

  test('#batch-selected sends the selection to Tools for a batch export', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item input[type=checkbox]').nth(0).check();
    await page.click('#batch-selected');
    expect(await waitForCall(page, 'open-studio')).toHaveLength(1);
  });

  test('#delete-selected asks again for more than one, then deletes them all, with Undo', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item input[type=checkbox]').nth(0).check();
    await page.locator('#media .item input[type=checkbox]').nth(1).check();
    await page.click('#delete-selected');
    await expect(page.locator('#delete-selected')).toHaveText('Delete 2?');
    expect(await callsTo(page, 'trash')).toHaveLength(0);
    await page.click('#delete-selected');
    await waitForCall(page, 'trash', 2);
    await expect(page.locator('#banner')).toContainText('Moved 2 to the Recycle Bin');
    await page.click('#banner .banner-action');
    await expect(page.locator('#banner')).toHaveText('Put back 2');
  });

  test('the Delete key deletes the selection, but not while typing', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item input[type=checkbox]').nth(0).check();
    await page.click('#view-all');
    await page.focus('#library-search');
    await page.keyboard.press('Delete');
    expect(await callsTo(page, 'trash')).toHaveLength(0);
    await page.click('#library-title');
    await page.keyboard.press('Delete');
    await waitForCall(page, 'trash');
  });

  test('screenshots can be selected to delete but not to edit', async ({ open }) => {
    const page = await open('panel');
    await page.click('.tab[data-kind="screenshot"]');
    await page.locator('#media .item input[type=checkbox]').first().check();
    await expect(page.locator('#merge-selected')).toBeHidden();
    await expect(page.locator('#delete-selected')).toBeVisible();
  });
});

test.describe('View all', () => {
  test('#view-all opens the library, and #library-back closes it', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await expect(page.locator('#library-tools')).toBeVisible();
    await expect(page.locator('#library-title')).toHaveText('All clips');
    await expect(page.locator('#media .item')).toHaveCount(6);
    await expect(page.locator('#open-editor')).toBeVisible();
    await page.click('#library-back');
    await expect(page.locator('#library-tools')).toBeHidden();
    await expect(page.locator('#media .item')).toHaveCount(5);
  });

  test('#library-search finds clips by name and tag', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await page.fill('#library-search', 'harbor');
    await expect(page.locator('#media .item')).toHaveCount(2);
    await page.fill('#library-search', '#funny');
    await expect(page.locator('#media .item')).toHaveCount(1);
    await page.fill('#library-search', 'nothing like this');
    await expect(page.locator('#empty')).toHaveText('Nothing matches that.');
  });

  test('#library-game, #library-tag and #library-sort filter and order the list', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await expect(page.locator('#library-game option')).toHaveText(['All games', 'Desktop', 'Harbor Siege', 'Moonlit Kart', 'Skyline Drift']);
    await page.selectOption('#library-game', 'Harbor Siege');
    await expect(page.locator('#media .item')).toHaveCount(2);
    await page.selectOption('#library-game', '');
    await expect(page.locator('#library-tag option')).toHaveText(['All tags', '#clutch', '#funny']);
    await page.selectOption('#library-tag', 'clutch');
    await expect(page.locator('#media .item')).toHaveCount(1);
    await page.selectOption('#library-tag', '');
    await page.selectOption('#library-sort', 'oldest');
    await expect(page.locator('#media .item-title').first()).toHaveText('Moonlit Kart');
    await page.selectOption('#library-sort', 'name');
    await expect(page.locator('#media .item-title').first()).toHaveText('Desktop');
    await page.selectOption('#library-sort', 'largest');
    expect((await callsTo(page, 'media-page')).at(-1).sort).toBe('largest');
  });

  test('the tag filter hides when no clip has a tag', async ({ open }) => {
    const page = await open('panel', { media: fixtures.state().media.map(({ tags, ...m }) => m) });
    await page.click('#view-all');
    await expect(page.locator('#library-tag')).toBeHidden();
  });

  test('#library-favourites shows favourites only', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await page.click('#library-favourites');
    await expect(page.locator('#library-favourites')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#media .item')).toHaveCount(1);
    await page.click('#library-favourites');
    await expect(page.locator('#media .item')).toHaveCount(6);
  });

  test('#make-reel opens what the filters show in the editor', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await page.selectOption('#library-game', 'Skyline Drift');
    await page.click('#make-reel');
    expect(await waitForCall(page, 'open-editor')).toHaveLength(2);
    expect((await callsTo(page, 'media-page')).at(-1)).toMatchObject({ newestReel: true, game: 'Skyline Drift', limit: 30 });
    await expect(page.locator('#banner')).toHaveText('Opened 2 in the editor. Trim them, then Merge and save.');
    await page.fill('#library-search', 'nothing like this');
    await page.click('#make-reel');
    await expect(page.locator('#banner')).toHaveText('Nothing matches these filters. Try another filter.');
  });

  test('#open-editor opens an empty editor', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await page.click('#open-editor');
    expect(await waitForCall(page, 'open-editor')).toEqual([]);
  });

  test('#find-overlaps lists clips of the same moment, to remove the shorter or keep both', async ({ open }) => {
    const media = fixtures.state().media;
    const pair = (keep, covered) => ({ keep: { file: media[keep].file, name: media[keep].name }, covered: { file: media[covered].file, name: media[covered].name } });
    const page = await open('panel', { overlaps: [pair(0, 1), pair(2, 3)] });
    await page.click('#view-all');
    await page.click('#find-overlaps');
    await expect(page.locator('#overlaps .overlaps-head')).toContainText('2 pairs show the same moment.');
    await expect(page.locator('#overlaps .overlap-text').first()).toHaveText('Skyline Drift, 18 min ago: the 15s clip is inside the 30s one');
    await page.locator('#overlaps .overlap').first().locator('text=Remove shorter').click();
    expect(await waitForCall(page, 'trash')).toBe(media[1].file);
    await expect(page.locator('#overlaps .overlap')).toHaveCount(1);
    await page.locator('#overlaps .overlap').first().locator('text=Keep both').click();
    expect(await waitForCall(page, 'keep-overlap')).toEqual({ keep: media[2].name, covered: media[3].name });
    await page.click('#overlaps >> text=Done');
    await expect(page.locator('#overlaps')).toBeHidden();
  });

  test('#find-overlaps says when nothing overlaps', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await page.click('#find-overlaps');
    await expect(page.locator('#overlaps')).toContainText('No clips overlap.');
  });

  test('#library-prev and #library-next page through a long library', async ({ open }) => {
    const base = fixtures.state().media[1];
    const media = Array.from({ length: 95 }, (_, i) => ({ ...base, file: base.file.replace('17-20-45', `10-${String(i).padStart(2, '0')}-00`),
      name: base.name.replace('17-20-45', `10-${String(i).padStart(2, '0')}-00`), mtime: base.mtime - i * 60000 }));
    const page = await open('panel', { media });
    await page.click('#view-all');
    await expect(page.locator('#library-range')).toHaveText('1–40 of 95');
    await expect(page.locator('#library-prev')).toBeDisabled();
    await page.click('#library-next');
    await expect(page.locator('#library-range')).toHaveText('41–80 of 95');
    await page.click('#library-next');
    await expect(page.locator('#library-range')).toHaveText('81–95 of 95');
    await expect(page.locator('#library-next')).toBeDisabled();
    await page.click('#library-prev');
    await expect(page.locator('#library-range')).toHaveText('41–80 of 95');
  });

  test('#session-history shows what an earlier session saved, and #session-filter clears it', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await expect(page.locator('#session-history option')).toHaveCount(3);
    await page.selectOption('#session-history', '0');
    await expect(page.locator('#media .item')).toHaveCount(2);
    await expect(page.locator('#session-filter')).toHaveText('Skyline Drift · 07/12/2026 · 2 clips ×');
    await page.click('#session-filter');
    await expect(page.locator('#session-filter')).toBeHidden();
    await expect(page.locator('#media .item')).toHaveCount(6);
  });
});

test.describe('last session card', () => {
  const session = { lastSession: { startMs: fixtures.NOW - 2 * fixtures.HOUR, endMs: fixtures.NOW - 0.2 * fixtures.HOUR, clips: 2, game: 'Skyline Drift' } };

  test('#session-review shows just that session\'s clips', async ({ open }) => {
    const page = await open('panel', session);
    await expect(page.locator('#session-text')).toHaveText('Last Skyline Drift session: 2 clips');
    await page.click('#session-review');
    await expect(page.locator('#library-tools')).toBeVisible();
    await expect(page.locator('#media .item')).toHaveCount(2);
    await expect(page.locator('#session-filter')).toHaveText('Skyline Drift · Last session · 2 clips ×');
  });

  test('#session-dismiss hides the card', async ({ open }) => {
    const page = await open('panel', session);
    await page.click('#session-dismiss');
    await waitForCall(page, 'dismiss-session');
    await expect(page.locator('#session')).toBeHidden();
  });
});

test('screenshot text search reads text in screenshots with the bundled model', async ({ open }) => {
  test.setTimeout(120000);
  const shot = fixtures.state().media.find((m) => m.kind === 'screenshot');
  const page = await open('panel');
  // A screenshot with words in it, drawn in the page, as the backend would read it from disk.
  await page.evaluate((s) => {
    const indexed = [];
    window.__mock.respond('screenshots-to-index', () => [{ file: s.file, size: s.size, mtime: s.mtime }]);
    window.__mock.respond('screenshot-image', async () => {
      const canvas = new OffscreenCanvas(640, 200);
      const draw = canvas.getContext('2d');
      draw.fillStyle = '#fff';
      draw.fillRect(0, 0, 640, 200);
      draw.fillStyle = '#000';
      draw.font = 'bold 64px Arial';
      draw.fillText('VICTORY LAP', 40, 120);
      return [...new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())];
    });
    window.__mock.respond('save-screenshot-text', (entries) => { indexed.push(...entries); window.__indexed = indexed; });
  }, shot);
  await page.click('#view-all');
  await page.click('.tab[data-kind="screenshot"]');
  await resetCalls(page);
  await page.fill('#library-search', 'victory');
  await expect(page.locator('#banner')).toHaveText('Screenshot text search is ready.', { timeout: 90000 });
  const text = await page.evaluate(() => window.__indexed?.[0]?.text ?? '');
  expect(text.toUpperCase()).toContain('VICTORY');
});
