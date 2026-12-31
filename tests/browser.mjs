import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { createApp } from '../server.mjs';
import { expected, listen, check, untilPaint, filter, getTrace, revision } from './helpers.mjs';
import { exerciseTransport } from './transport.mjs';

const recording = process.argv.includes('--record');
const channel = process.argv.find((a) => a.startsWith('--channel='))?.slice(10);
const server = createApp({}, () => {
  throw Error('Unconfigured test must not call a provider');
});
const url = await listen(server);
const file = pathToFileURL('a2ui-map-offline.html').href;
const browser = await chromium.launch({
  channel,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio'],
});
const errors = [];
const results = {
  utc: new Date().toISOString(),
  platform: os.version() + ' ' + os.release() + ' ' + os.arch(),
  node: process.version,
  browser: (channel || 'Chromium') + ' ' + browser.version(),
  cpu: os.cpus()[0].model,
  reference: expected,
  sites: {},
  realText: '未实测',
  realVoice: '未实测',
  realSTT: '未实测',
};
mkdirSync('output/playwright', { recursive: true });
mkdirSync('checks', { recursive: true });

async function shot(p, name) {
  if (recording) await p.locator('main').screenshot({ path: 'output/playwright/' + name + '.png' });
}
async function scroll(p, selector) {
  const r = await p.locator(selector).evaluate((el) => {
    const { scrollWidth, scrollHeight, clientWidth, clientHeight } = el;
    el.scrollTop = scrollHeight;
    const end = el.scrollTop;
    el.scrollTop = 0;
    return { scrollWidth, scrollHeight, clientWidth, clientHeight, end };
  });
  assert.equal(r.scrollWidth, r.clientWidth);
  assert.ok(r.end > 0 && r.scrollHeight > r.clientHeight && r.clientHeight > 80);
  return r;
}

async function exercise(site) {
  const offline = site === 'offline';
  const stats = {
    cases: [],
    replayMs: [],
    actions: [],
    externalRequests: [],
    recording: '仅 localhost',
    requests: [],
  };
  for (let run = 0; run < 5; run++) {
    const ctx = await browser.newContext({ offline, viewport: { width: 400, height: 540 } });
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('503')) errors.push(m.text());
    });
    p.on('request', (r) => {
      const req = r.url();
      if (req.startsWith(url) && !run) stats.requests.push(r.method() + ' /' + req.slice(url.length));
      if (!req.startsWith('blob:') && req !== file && (!req.startsWith(url) || offline))
        stats.externalRequests.push(req);
    });
    await p.goto(offline ? file : url);
    await untilPaint(p, 'replay');
    await check(p, 'all');
    const total = (await p.locator('.footer span').innerText()).match(/回放 ([\d.]+) ms/);
    assert.ok(total);
    stats.replayMs.push(Number(total[1]));
    assert.ok(Number(total[1]) < 2000, '回放从进入 renderer 至可用必须低于 2 秒');
    if (run) {
      await ctx.close();
      continue;
    }
    assert.equal(await p.locator('.mode').textContent(), 'A2UI 消息回放，未调用模型');
    assert.equal(await p.locator('.synthetic').textContent(), '示意地图 · 合成数据');
    assert.equal(await p.locator('.compose').count(), offline ? 0 : 1);
    if (offline) {
      // Chromium can report navigator.onLine=true on file: even with
      // Playwright offline. Verify network isolation with an actual request.
      assert.ok((await fetch(url)).ok);
      const probe = await ctx.newPage();
      await assert.rejects(probe.goto(url), /ERR_INTERNET_DISCONNECTED/);
      await probe.close();
      stats.offlineProbe = 'ERR_INTERNET_DISCONNECTED';
    }
    const handle = await p
      .locator('a2ui-basic-column')
      .evaluateHandle((el) => el.context.dataContext.surface);
    const same = () =>
      p.evaluate(
        (original) =>
          original === document.querySelector('a2ui-basic-column').context.dataContext.surface,
        handle,
      );
    stats.cases.push(await check(p, 'all'));
    await shot(p, site + '-400-all');
    stats.list = await scroll(p, 'a2ui-list');
    await p.locator('.marker[data-id="p10"]').click();
    await p.waitForFunction(() => document.querySelector('a2ui-list').scrollTop > 0);
    assert.equal(await p.locator('.place[aria-pressed=true]').getAttribute('data-id'), 'p10');
    await p.locator('.place[data-id="p07"]').click();
    assert.equal(await p.locator('.marker[aria-pressed=true]').getAttribute('data-id'), 'p07');
    await filter(p);
    assert.equal(await p.locator('.marker[aria-pressed=true]').count(), 0);
    stats.cases.push(await check(p, 'museum'));
    await shot(p, site + '-400-museum');
    const trace = await getTrace(p);
    assert.deepEqual(
      trace.messages.map((m) => Object.keys(m).find((k) => k !== 'version')),
      ['createSurface', 'updateComponents', 'updateDataModel', 'action', 'updateDataModel'],
    );
    assert.ok(
      trace.messages.every(
        (m) => m.version === '1.0' && Object.values(m)[1].surfaceId === 'downtown-walk',
      ),
    );
    assert.equal(trace.messages[3].action.sourceComponentId, 'filter');
    assert.equal(trace.messages[3].action.name, 'filterPlaces');
    assert.equal(trace.messages[3].action.context.intent, 'museum');
    assert.deepEqual(
      trace.messages[4].updateDataModel.value.places.map((p) => p.id),
      expected.museum.map((p) => p.id),
    );
    assert.equal(trace.times.voice, '未实测');
    assert.equal(trace.times.text, '未实测');
    if (recording && !offline) {
      const catalog = JSON.parse(readFileSync('data/catalog.json', 'utf8'));
      const registered = await handle.evaluate((sf) => [...sf.defaultCatalog.components.keys()]);
      assert.deepEqual(registered, Object.keys(catalog.components));
      writeFileSync(
        'checks/wire.json',
        JSON.stringify({ registered, messages: trace.messages }, null, 2),
      );
    }
    await p.locator('.footer').click();
    await shot(p, site + '-messages');
    await p.locator('summary').nth(1).click();
    assert.match(await p.locator('details[open] pre').innerText(), /filterPlaces/);
    await p.locator('summary').first().click();
    stats.trace400 = await scroll(p, '.trace');
    await p.locator('.footer').click();
    const current = await revision(p);
    await p.setViewportSize({ width: 480, height: 640 });
    await p.locator('select').selectOption('480');
    assert.equal(await revision(p), current);
    assert.equal(await same(), true);
    stats.cases.push(await check(p, 'museum', 480));
    await shot(p, site + '-480-museum');
    await p.locator('.footer').click();
    await p.locator('summary').first().click();
    stats.trace480 = await scroll(p, '.trace');
    await p.locator('.footer').click();
    await filter(p);
    stats.cases.push(await check(p, 'all', 480));
    await shot(p, site + '-480-all');
    await scroll(p, 'a2ui-list');
    await p.locator('select').selectOption('400');
    await p.setViewportSize({ width: 400, height: 540 });
    for (let k = 0; k < 4; k++) {
      await filter(p);
      await check(p, k % 2 ? 'all' : 'museum');
    }
    const traceAgain = await getTrace(p);
    assert.equal(traceAgain.messages.filter((m) => m.createSurface).length, 1);
    assert.equal(traceAgain.messages.filter((m) => m.updateComponents).length, 1);
    stats.actions = traceAgain.messages.filter((m) => m.action).map((m) => m.action.context.intent);
    assert.deepEqual(stats.actions, ['museum', 'all', 'museum', 'all', 'museum', 'all']);
    assert.equal(await same(), true);
    stats.sameSurface = true;
    assert.equal(await p.evaluate(() => performance.getEntriesByType('navigation').length), 1);
    if (!offline) {
      await filter(p);
      await p.getByRole('button', { name: '提交', exact: true }).click();
      await p.locator('aside').filter({ hasText: 'MODEL_API_KEY' }).waitFor();
      await check(p, 'museum');
      await p.getByRole('button', { name: '开始录音' }).click();
      const done = p.getByRole('button', { name: '说完了' });
      await done.waitFor();
      await p.waitForTimeout(1150);
      assert.equal(await done.isEnabled(), true);
      await done.click();
      await p.locator('aside').filter({ hasText: 'STT_API_KEY' }).waitFor();
      const play = p.getByRole('button', { name: '回听', exact: true });
      await play.click();
      await p.getByRole('button', { name: '暂停', exact: true }).waitFor();
      await play.waitFor();
      await check(p, 'museum');
      assert.deepEqual(stats.requests, ['GET /', 'GET /api/status', 'POST /api/text', 'GET /api/status']);
      await shot(p, 'localhost-mic');
      stats.recording = '模拟麦克风，手动停止，浏览器播放并自然结束，无密钥，结果保留';
    }
    await ctx.close();
  }
  assert.deepEqual(stats.externalRequests, []);
  stats.medianMs = [...stats.replayMs].sort((a, b) => a - b)[2];
  results.sites[site] = stats;
  console.log(
    site,
    stats.replayMs,
    'median',
    stats.medianMs,
    stats.actions,
    'sameSurface',
    stats.sameSurface,
  );
}
try {
  await exercise('offline');
  await exercise('localhost');
  await exerciseTransport(browser);
  results.simulation = '模拟供应商响应，仅验证文本与录音流程、时序、错误保护，不计为真实调用';
  assert.deepEqual(errors, []);
  if (recording) writeFileSync('checks/browser.json', JSON.stringify(results, null, 2));
  else if (process.argv.includes('--verify-record')) {
    const saved = JSON.parse(readFileSync('checks/browser.json', 'utf8'));
    assert.deepEqual(saved.reference, expected);
    for (const site of ['localhost', 'offline'])
      assert.deepEqual(saved.sites[site].cases, results.sites[site].cases);
  }
  console.log('PASS', results.browser, results.platform);
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
