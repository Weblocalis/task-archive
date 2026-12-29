import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { DASHBOARD } from '../cloud/dashboard.js';

// Run with node scripts/check-dashboard.mjs after installing Playwright Chromium.
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 320, height: 680 } });
  await page.route('**/*', route => route.request().resourceType() === 'document'
    ? route.fulfill({ contentType: 'text/html', body: DASHBOARD })
    : route.abort());
  await page.goto('http://localhost/');
  await page.locator('#authGateScreen').waitFor();
  await page.evaluate(() => {
    applyAuthUI(true, { email: 'test@example.com' });
    itineraryData = { steps: [{ status: 'acceptée', endUtcMs: 1 }] };
    missions = [{ taskId: '1', title: 'Montage', amountEUR: 100, effectiveHourlyEUR: 41 }];
    render();
    renderFieldHome();
  });
  assert.equal(await page.locator('#pwaInstallBtn').isVisible(), false);
  await page.locator('#pwaInstallBtn').evaluate(button => { button.hidden = false; });
  for (const width of [320, 390, 768, 1024, 1280]) {
    await page.setViewportSize({ width, height: 740 });
    const nav = page.locator(width < 768 ? '#mobileTabBar' : '.desktop-nav');
    for (const tab of ['Itinerary', 'Settings', 'Import', 'Missions']) {
      const button = nav.locator('[data-tab="tab' + tab + '"]');
      await button.click();
      assert.equal(await button.getAttribute('aria-current'), 'page');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), tab + ' ' + width);
    }
    assert.equal(await page.locator('#mobileCards').isVisible(), width < 960);
    await page.locator('#jumpToMissions').click();
    assert.ok(await page.locator('#missionTools').evaluate(el => el === document.activeElement));
    await page.locator('#fieldNextCard button').click();
    assert.ok(await page.locator('#itinFormModal').isVisible());
    await page.locator('#itinFormCloseBtn').click();
  }
} finally {
  await browser.close();
}
