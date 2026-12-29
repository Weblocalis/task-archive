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

  // Check a standalone detail archive without sending it as a board snapshot.
  await page.evaluate(() => switchTab('tabImport'));
  const detail = [
    'Content-Type: multipart/related; boundary="task-sample"', '',
    '--task-sample', 'Content-Type: text/html', '',
    '<div>Task n°1312939 à Vendée</div><span>Paiement</span><b>€46.70</b>',
    '<span>*&nbsp;comprend une prime de </span><b>21.00</b><span> €</span>',
    '<div>IMPORTANT La prime de €21</div>', '--task-sample--'
  ].join('\r\n');
  await page.locator('#mhtFileInput').setInputFiles({
    name: 'task.mht', mimeType: 'message/rfc822', buffer: Buffer.from(detail)
  });
  await page.locator('#mhtPreview .has-bonus').waitFor();
  const imported = JSON.parse(await page.locator('#missionJson').inputValue());
  assert.equal(imported.snapshot, false);
  assert.equal(imported.trigger, 'task-bonuses');
  assert.equal(imported.missions[0].bonusEUR, 21);
  assert.equal(imported.missions[0].amountEUR, 46.7);
  assert.match(await page.locator('#mhtPreview').innerText(), /25,70/);

  // Simulate an authenticated session and a planning change during analysis.
  page.setDefaultTimeout(5000);
  const taskPage = 'https://taskrabbitlimited.outsystemsenterprise.com/TaskPortal/task_page?distance=0&location_given=false&taskid=';
  const ids = ['1312614', '1312939', '1313523'];
  let requests = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/itinerary/evaluate', async route => {
    const n = ++requests;
    if (n === 1) await pending;
    if (n === 3) return route.fulfill({ status: 503, json: { error: 'Indisponible' } });
    await route.fulfill({ json: { evaluations: [
      { title: 'Mission ' + n, taskId: ids[0] },
      { title: 'Mission B', taskId: Number(ids[1]) },
      { title: 'Mission C', url: taskPage + ids[2] },
      { title: 'Sans référence', url: 'https://example.org/task?taskid=42' }
    ] } });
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
  await page.setViewportSize({ width: 320, height: 740 });
  const links = page.locator('#itinEvalList').getByRole('link', { name: 'Demander la Task' });
  assert.deepEqual(await links.evaluateAll(items => items.map(a => a.href)), ids.map(id => taskPage + id));
  assert.ok(await links.evaluateAll(items => items.every(a => a.scrollWidth <= a.clientWidth)));
  await page.evaluate(taskId => renderImpactModalContent({ taskId, title: 'Mission' }, {}), ids[0]);
  assert.equal(await page.locator('#impactModalBody .task-request a').getAttribute('href'), taskPage + ids[0]);

  // The first refresh upgrades a mission from a snapshot with the old price floor.
  let recalculations = 0;
  await page.route('**/api/runs', route => route.fulfill({ json: { runs: [] } }));
  await page.route('**/api/recalculate', route => {
    recalculations++;
    return route.fulfill({ json: { recalculated: 1 } });
  });
  await page.route('**/api/missions', route => route.fulfill({ json: { missions: [{
    taskId: '5', title: 'Petite intervention', amountEUR: 18, durationHours: 0.5,
    excluded: !recalculations, effectiveHourlyEUR: recalculations ? 26 : null
  }] } }));
  await page.evaluate(async () => { switchTab('tabMissions'); await refresh(); });
  assert.match(await page.locator('#fieldOppsCard').innerText(), /Petite intervention/);
  await page.evaluate(() => refresh());
  assert.equal(recalculations, 1);
} finally {
  await browser.close();
}
