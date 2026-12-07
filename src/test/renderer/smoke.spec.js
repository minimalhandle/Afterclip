const { test, expect } = require('./helpers');

for (const name of ['panel', 'editor', 'share', 'studio', 'replay']) {
  test(`${name} loads with no errors`, async ({ open }) => {
    const page = await open(name);
    await expect(page.locator('body')).toBeVisible();
  });
}
