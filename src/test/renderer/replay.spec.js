// The instant replay window: it plays the temporary replay file the backend names, or says it can't.
const { test, expect } = require('./helpers');

test('the instant replay plays, muted, with controls', async ({ open }) => {
  const page = await open('replay');
  const video = page.locator('#replay-video');
  await expect(video).toHaveAttribute('src', /^http:\/\/asset\.localhost\/.*afterclip-replay\.mp4$/);
  await page.waitForFunction(() => { const v = document.getElementById('replay-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.2; }, null, { timeout: 15000 });
  expect(await video.evaluate((v) => [v.muted, v.controls])).toEqual([true, true]);
  await expect(page.locator('#replay-error')).toBeHidden();
});

test('a replay that can\'t play says so', async ({ open, page }) => {
  await page.route('http://asset.localhost/**', (route) => route.fulfill({ status: 200, contentType: 'video/mp4', body: 'not a video' }));
  await open('replay');
  await expect(page.locator('#replay-error')).toHaveText('Preview unavailable for this video format.');
});
