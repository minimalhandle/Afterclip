// Screenshots of every view, settings section and window, compared with the baselines in baselines/ci (on GitHub)
// or baselines/local (on your PC). A change in look fails here until the new look is accepted with
//   npm run test:renderer -- visual --update-snapshots
// Each window is shot at its size in the app. Settings sections are shot whole: the window grows to fit them.
// Videos, and the layout preview drawn from one, are hidden in the shots, since a decoded frame can differ by a
// pixel between machines. They're made invisible rather than masked: a mask covers a video's whole box, which can
// be bigger than its picture and hide the controls beside it.
const { test, expect, fixtures } = require('./helpers');

const HIDDEN = 'video, #vertical-preview';

/** Grows the window until a scrolling part fits, so its whole content is in the shot. */
async function fitHeight(page, selector) {
  for (let i = 0; i < 3; i++) {
    const extra = await page.locator(selector).evaluate((e) => e.scrollHeight - e.clientHeight);
    if (extra <= 0) break;
    const size = page.viewportSize();
    await page.setViewportSize({ width: size.width, height: size.height + extra });
  }
  // A click lower down may have scrolled the part; the shot starts from its top.
  await page.locator(selector).evaluate((e) => { e.scrollTop = 0; document.scrollingElement.scrollTop = 0; });
}

// Check the new controls in the full layout before comparing the existing sections with their baselines.
async function fitSnapshotSections(page, container, separateControls) {
  const viewport = page.viewportSize();
  await fitHeight(page, container);
  expect(await page.evaluate(layoutProblems), 'overlapping or cut-off controls in the full layout').toEqual([]);
  await page.locator(separateControls).evaluateAll((elements) => elements.forEach((element) => { element.hidden = true; }));
  await page.setViewportSize(viewport);
  await fitHeight(page, container);
}

/**
 * Controls that overlap each other, or stick out of the box that clips them, which a screenshot can't be trusted
 * to show: a few pixels of overlap are easy to miss when accepting a new look.
 */
function layoutProblems() {
  const name = (e) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}${e.id ? '' : ` "${(e.textContent || e.getAttribute('aria-label') || e.placeholder || '').trim().slice(0, 30)}"`}`;
  const shown = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    for (let a = e; a; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
    }
    return true;
  };
  // Menus, banners and the buttons on a thumbnail are positioned over other things on purpose.
  const placedOnTop = (e, other) => {
    for (let a = e; a && !a.contains(other); a = a.parentElement) {
      if (['absolute', 'fixed', 'sticky'].includes(getComputedStyle(a).position)) return true;
    }
    return false;
  };
  // The part of a control that can be seen: a list that scrolls cuts off what's scrolled out of it.
  const seen = (e) => {
    let { left, top, right, bottom } = e.getBoundingClientRect();
    for (let a = e.parentElement; a; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      const box = a.getBoundingClientRect();
      [left, top, right, bottom] = [Math.max(left, box.left), Math.max(top, box.top), Math.min(right, box.right), Math.min(bottom, box.bottom)];
    }
    return { left, top, right, bottom };
  };
  const controls = [...document.querySelectorAll('button, input:not([type=hidden]), select, textarea, label')].filter(shown);
  const problems = [];
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const [a, b] = [controls[i], controls[j]];
      if (a.contains(b) || b.contains(a) || placedOnTop(a, b) || placedOnTop(b, a)) continue;
      const [p, q] = [seen(a), seen(b)];
      const x = Math.min(p.right, q.right) - Math.max(p.left, q.left);
      const y = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
      if (x > 2 && y > 2) problems.push(`${name(a)} overlaps ${name(b)} by ${Math.round(x)}×${Math.round(y)}`);
    }
    const e = controls[i];
    // A label that doesn't clip still lets a control inside it spill over whatever comes next.
    if (e.tagName === 'LABEL' && e.scrollWidth > e.clientWidth + 1) problems.push(`${name(e)} is ${e.scrollWidth - e.clientWidth}px too narrow for what's in it`);
    const r = e.getBoundingClientRect();
    for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) {
      if (getComputedStyle(a).overflowX === 'visible') continue;
      const box = a.getBoundingClientRect();
      if (r.right > box.right + 1 || r.left < box.left - 1) problems.push(`${name(e)} sticks out of ${name(a)} by ${Math.round(Math.max(r.right - box.right, box.left - r.left))}px`);
      break;
    }
  }
  return problems;
}

const shot = async (page, name, options = {}) => {
  // Fonts, images and the last layout settle before the shot.
  await page.evaluate(() => document.fonts.ready);
  expect.soft(await page.evaluate(layoutProblems), 'overlapping or cut-off controls').toEqual([]);
  // The mouse is left where the last click was, which can be over a thumbnail it then scrubs.
  await page.mouse.move(0, 0);
  // Set from a script, as the pages' security policy blocks the style sheet Playwright's own style option adds.
  await page.evaluate((selector) => document.querySelectorAll(selector).forEach((e) => { e.style.visibility = 'hidden'; }), HIDDEN);
  await expect(page).toHaveScreenshot(`${name}.png`, options);
};

test.describe('panel', () => {
  test('home', async ({ open }) => {
    const page = await open('panel');
    await expect(page.locator('#media .item img[src^="data:"]')).toHaveCount(5);
    await shot(page, 'panel-home');
  });

  test('home while recording, privacy paused, with the mic muted and Clean Mic on', async ({ open }) => {
    const page = await open('panel', { settings: { micMuted: true, cleanMic: true }, status: { recording: true, privacyPaused: true, canPauseRecording: true } });
    await expect(page.locator('#media .item img[src^="data:"]')).toHaveCount(5);
    await shot(page, 'panel-home-recording');
  });

  test('home with an update ready', async ({ open }) => {
    const page = await open('panel', { update: { status: 'ready', version: '1.10.0', notes: '- Faster saves.', installsAt: fixtures.NOW + 600000 } });
    await shot(page, 'panel-update-ready');
  });

  test('home with patch notes', async ({ open }) => {
    const page = await open('panel', { settings: { seenVersion: '1.9.0' } });
    await shot(page, 'panel-whats-new');
  });

  test('home with the Stream Deck offer', async ({ open }) => {
    const page = await open('panel', { streamDeck: { offer: 'install', available: 'install' } });
    await shot(page, 'panel-stream-deck-offer');
  });

  test('home with the usage question', async ({ open }) => {
    const page = await open('panel', { settings: { usagePing: null } });
    await shot(page, 'panel-usage-offer');
  });

  test('home recording a capture card, with its HDR hint', async ({ open }) => {
    const page = await open('panel', { settings: { captureCard: true, captureCardDevice: 'capture-card-1' }, capture: { mode: 'card', suggestCardHdr: true, noPicture: true } });
    await shot(page, 'panel-capture-card');
  });

  test('home with a game needing administrator rights and an unplugged mic', async ({ open }) => {
    const page = await open('panel', { capture: { mode: 'fallback', app: 'Harbor Siege', needsAdmin: true }, status: { missingAudio: ['Microphone (USB Mic)'] } });
    await shot(page, 'panel-warnings');
  });

  test('home with the last session card', async ({ open }) => {
    const page = await open('panel', { lastSession: { startMs: fixtures.NOW - 7200000, endMs: fixtures.NOW - 720000, clips: 2, game: 'Skyline Drift' } });
    await shot(page, 'panel-session');
  });

  test('empty library', async ({ open }) => {
    const page = await open('panel', { media: [] });
    await shot(page, 'panel-empty');
  });

  test('View all', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await expect(page.locator('#media .item img[src^="data:"]')).toHaveCount(6);
    await shot(page, 'panel-view-all');
  });

  test('View all with a selection and a clip menu open', async ({ open }) => {
    const page = await open('panel');
    await page.click('#view-all');
    await page.locator('#media .item input[type=checkbox]').nth(1).check();
    await page.locator('#media .item input[type=checkbox]').nth(2).check();
    await page.locator('#media .item .more').first().click();
    await shot(page, 'panel-view-all-menu');
  });

  test('View all with overlapping clips', async ({ open }) => {
    const media = fixtures.state().media;
    const page = await open('panel', { overlaps: [{ keep: { file: media[0].file, name: media[0].name }, covered: { file: media[1].file, name: media[1].name } }] });
    await page.click('#view-all');
    await page.click('#find-overlaps');
    await shot(page, 'panel-overlaps');
  });

  test('a banner with Undo', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item .more').first().click();
    await page.click('.menu >> text=Delete');
    await expect(page.locator('#banner .banner-action')).toBeVisible();
    await shot(page, 'panel-banner-undo');
  });

  test('renaming a clip', async ({ open }) => {
    const page = await open('panel');
    await page.locator('#media .item .more').first().click();
    await page.click('.menu >> text=Rename');
    await shot(page, 'panel-rename');
  });
});

test.describe('settings', () => {
  test('sections', async ({ open }) => {
    const page = await open('panel');
    await page.click('#open-settings');
    await shot(page, 'settings');
  });

  for (const [pane, changes] of [['general', {}], ['video', {}], ['audio', {}], ['controls', {}], ['games', {}], ['clips', {}],
    ['video', { settings: { captureCard: true, captureCardDevice: 'capture-card-1', cameraEnabled: true } }],
    ['controls', { settings: { autoClip: true, controllerEnabled: true, remoteStreamDeck: true }, remote: { on: true, address: 'http://192.168.1.20:4468/?k=abc123' } }],
    ['clips', { settings: { weeklyReel: true, discordWebhooks: [{ name: 'Clips', url: 'https://discord.com/api/webhooks/1/abc' }], uploadUrl: 'http://clips.example' } }]]) {
    const name = `settings-${pane}${Object.keys(changes).length ? '-filled' : ''}`;
    test(name, async ({ open }) => {
      const page = await open('panel', changes);
      await page.click('#open-settings');
      await page.click(`#settings-list [data-pane="${pane}"]`);
      if (pane === 'video') await expect(page.locator('#stat-fps')).toHaveText('60 fps');
      if (pane === 'games') await expect(page.locator('#game-picker .picker-row')).toHaveCount(2);
      if (pane === 'audio') await page.waitForFunction(() => document.querySelector('[data-meter="-1"]')?.style.transform.startsWith('scaleX(0.7'));
      const container = `.pane[data-pane="${pane}"]`;
      if (pane === 'video') await fitSnapshotSections(page, container, '.setting:has(#keepSwitchReplay)');
      else await fitHeight(page, container);
      await shot(page, name);
    });
  }
});

test.describe('editor', () => {
  test('empty', async ({ open }) => {
    const page = await open('editor');
    await expect(page.locator('#library .lib-item img[src^="data:"]').first()).toBeVisible();
    await shot(page, 'editor-empty');
  });

  test('with two clips on the timeline', async ({ open }) => {
    const clips = fixtures.state().media;
    const page = await open('editor', { editorFiles: [clips[0].file, clips[2].file] });
    await page.waitForFunction(() => document.getElementById('video').readyState >= 2 && !document.getElementById('loudest').disabled);
    await page.check('#precise');
    await page.waitForFunction(() => [...document.querySelectorAll('#library .lib-item img')].every((i) => !i.getAttribute('src') || (i.complete && i.naturalWidth > 0))
      && document.querySelector('#library .lib-item img[src]'));
    await shot(page, 'editor-timeline');
  });
});

test.describe('Edit and share', () => {
  const states = [['share', null], ['share-recipes', 'recipes'], ['share-layout', 'layout'], ['share-angles', 'angles'], ['share-edits', 'edits'],
    ['share-bookmarks', 'bookmarks'], ['share-highlights', 'highlights'], ['share-phone', 'phone']];
  for (const [name, option] of states) {
    test(name, async ({ open }) => {
      const source = fixtures.state().shareSource;
      const page = await open('share', {
        shareSource: { ...source, hasBookmarks: true, isRecording: true, channels: [{ index: 0, name: 'Clips' }, { index: 1, name: 'Friends' }], canUpload: true },
        markers: [{ time: 1.5, title: 'clutch' }, { time: 4, title: '' }], bookmarks: [{ time: 3, title: 'Loud moment' }],
      });
      await page.waitForFunction(() => !$('share-tools').hidden && $('share-video').readyState >= 2);
      if (option) await page.click(`#show-${option}`);
      if (option === 'bookmarks') await page.click('#bookmark-load');
      if (option === 'highlights') await expect(page.locator('#highlight-markers input')).toHaveCount(2);
      if (option === 'phone') await page.click('#phone-start');
      // The layout preview is drawn from the video, so it's hidden in the shot with it.
      await shot(page, name);
    });
  }
});

test.describe('Tools', () => {
  test('Tools', async ({ open }) => {
    const page = await open('studio', { studio: { ...fixtures.state().studio, selection: [fixtures.state().media[0].file],
      jobs: [{ id: 1, file: 'C:\\Clips\\Skyline Drift.mp4', recipe: 'Discord small', status: 'failed', detail: 'The clip is missing.' }] } });
    await expect(page.locator('#batch-jobs .studio-job')).toHaveCount(1);
    await fitSnapshotSections(page, '.studio-window', '#folder-organizer, #storage-cleanup-preview');
    await shot(page, 'tools');
  });

  test('Tools with a capture report and the audio check', async ({ open }) => {
    const page = await open('studio');
    await page.click('#measure-capture');
    await page.click('#save-capture-baseline');
    await page.click('#measure-capture');
    await page.click('#audio-load');
    await page.click('#audio-test');
    await expect(page.locator('#audio-results p')).toHaveCount(2);
    await fitSnapshotSections(page, '.studio-window', '#folder-organizer, #storage-cleanup-preview');
    await shot(page, 'tools-reports');
  });
});

test('instant replay', async ({ open }) => {
  const page = await open('replay');
  await page.waitForFunction(() => document.getElementById('replay-video').readyState >= 2);
  await shot(page, 'instant-replay');
});
