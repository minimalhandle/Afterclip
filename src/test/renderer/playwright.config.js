// The renderer suite: Afterclip's real pages in Chromium, with the Rust backend replaced by mock-tauri.js.
//   npm run test:renderer                        run it
//   npm run test:renderer -- --update-snapshots  accept the current look as the new screenshot baselines
// See docs/TESTING.md.
const path = require('node:path');
const { defineConfig } = require('@playwright/test');

// Text renders differently on each Windows version (Windows 11 has Segoe UI Variable, GitHub's Windows Server
// doesn't), so GitHub's baselines are committed and a local run keeps its own, uncommitted, beside them.
const baselines = process.env.AFTERCLIP_BASELINES ?? (process.env.CI ? 'ci' : 'local');

module.exports = defineConfig({
  testDir: __dirname,
  testMatch: '*.spec.js',
  globalSetup: require.resolve('./global-setup'),
  outputDir: path.join(__dirname, '.results'),
  snapshotPathTemplate: `{testDir}/baselines/${baselines}/{arg}{ext}`,
  // A missing baseline is written, not failed, so a new screen only needs --update-snapshots on GitHub's runner.
  updateSnapshots: process.env.CI ? 'none' : 'missing',
  fullyParallel: true,
  workers: process.env.CI ? 2 : undefined,
  retries: process.env.CI ? 1 : 0,
  timeout: 30000,
  reporter: process.env.CI ? [['list'], ['html', { outputFolder: path.join(__dirname, '.report'), open: 'never' }]] : 'list',
  expect: {
    toHaveScreenshot: { maxDiffPixelRatio: 0.01, threshold: 0.2, animations: 'disabled', caret: 'hide', scale: 'css' },
  },
  use: {
    // Edge, because WebView2, which shows Afterclip's windows, is Edge. Playwright's own Chromium can't play H.264.
    browserName: 'chromium',
    channel: process.env.AFTERCLIP_BROWSER ?? 'msedge',
    locale: 'en-GB',
    timezoneId: 'UTC',
    colorScheme: 'dark',
    deviceScaleFactor: 1,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
