// Playwright is loaded from the development tree, while both pages are
// launched exclusively from the extracted archive, with no installed modules.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { check, filter, untilPaint } from './helpers.mjs';

const project = process.argv[2];
const port = Number(process.argv[3] || 4319);
assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535);
assert.ok(project && !existsSync(join(project, 'node_modules')));
const browser = await chromium.launch();
try {
  for (const offline of [true, false]) {
    const context = await browser.newContext({ offline, viewport: { width: 400, height: 540 } });
    const page = await context.newPage();
    const target = offline
      ? pathToFileURL(join(project, 'a2ui-map-offline.html')).href
      : 'http://127.0.0.1:' + port + '/';
    await page.goto(target);
    await untilPaint(page, 'replay');
    await check(page, 'all');
    if (offline) assert.equal(await page.locator('.duplex-start').count(), 0);
    else {
      await page.getByRole('button', { name: '全双工' }).click();
      await page.locator('aside').filter({ hasText: 'MODELBEST_API_KEY' }).waitFor();
      await page.getByRole('button', { name: '关闭提示' }).click();
    }
    await filter(page);
    await check(page, 'museum');
    await page.setViewportSize({ width: 480, height: 640 });
    await page.locator('select').selectOption('480');
    await check(page, 'museum', 480);
    console.log(offline ? 'file: offline PASS' : 'extracted localhost PASS', port);
    await context.close();
  }
} finally {
  await browser.close();
}
