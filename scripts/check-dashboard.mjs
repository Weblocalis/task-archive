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
      assert.equal(await page.locator('.view-pane.active .page-heading h1').innerText(), await button.innerText());
      if (tab === 'Itinerary') {
        await page.locator('#tabItinerary .page-heading button').click();
        assert.ok(await page.locator('#itinCfgAddress').isVisible());
        await page.locator('#itinSettingsDetails summary').click();
        await button.click();
      }
      if (tab === 'Settings') {
        for (const summary of await page.locator('#tabSettings summary').all()) {
          await summary.click();
          assert.ok(await summary.evaluate(el => {
            const panel = el.parentElement;
            return panel.open && panel.scrollWidth <= panel.clientWidth;
          }), await summary.innerText() + ' ' + width);
          await summary.click();
        }
      }
      assert.equal(await button.getAttribute('aria-current'), 'page');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), tab + ' ' + width);
    }
    assert.equal(await page.locator('#mobileCards').isVisible(), width < 960);
    await nav.locator('[data-tab="tabImport"]').click();
    await page.getByText('Configurer les alertes', { exact: true }).click();
    assert.ok(await page.locator('#cfg-alertsEnabled').isVisible());
    await page.locator('#settingsAlertsDetails summary').click();
    await nav.locator('[data-tab="tabMissions"]').click();
    await page.getByText('Modifier l’objectif', { exact: true }).click();
    assert.ok(await page.locator('#cfg-monthlyGoalEUR').isVisible());
    await page.locator('#settingsGoalDetails summary').click();
    await nav.locator('[data-tab="tabMissions"]').click();
    await page.locator('#jumpToMissions').click();
    assert.ok(await page.locator('#missionTools').evaluate(el => el === document.activeElement));
    await page.locator('#fieldNextCard button').click();
    assert.ok(await page.locator('#itinFormModal').isVisible());
    await page.locator('#itinFormCloseBtn').click();
  }

  // Simulate an authenticated session and a planning change during analysis.
  page.setDefaultTimeout(5000);
  let requests = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/itinerary/evaluate', async route => {
    const n = ++requests;
    if (n === 1) await pending;
    if (n === 3) return route.fulfill({ status: 503, json: { error: 'Indisponible' } });
    await route.fulfill({ json: { evaluations: [{ title: 'Mission ' + n, taskId: '1' }] } });
  });
  await page.evaluate(() => {
    sessionUnlocked = true;
    switchTab('tabMissions');
    itineraryData = null;
    switchTab('tabItinerary');
    renderItineraryAll({ steps: [] });
  });
  await page.waitForFunction(() => document.querySelector('#itinEvalStatus').textContent.includes('Simulation'));
  await page.evaluate(() => {
    switchTab('tabItinerary');
    renderItineraryAll({ steps: [] });
    renderItineraryAll({ steps: [] });
  });
  release();
  await page.locator('#itinEvalList').getByText('Mission 2', { exact: true }).waitFor();
  assert.equal(requests, 2);
  assert.equal(await page.locator('#itinEvalBtn').isVisible(), false);
  await page.evaluate(() => { switchTab('tabMissions'); switchTab('tabItinerary'); });
  await page.locator('#itinEvalBtn').click();
  await page.locator('#itinEvalList').getByText('Mission 4', { exact: true }).waitFor();
  assert.equal(requests, 4);
} finally {
  await browser.close();
}
