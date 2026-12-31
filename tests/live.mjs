// Explicit opt-in only. Starts an isolated loopback backend, the only reader
// of .env. Never run from "npm test". Makes exactly two text submissions on success.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createApp } from '../server.mjs';
import { listen, check, untilPaint, getTrace, revision, withinBudget } from './helpers.mjs';

const server = createApp();
const url = await listen(server);
let browser;
try {
  const status = await (await fetch(url + 'api/status')).json();
  if (!status.model.ready) {
    console.log('真实文本未实测。' + status.model.reason);
    process.exitCode = 2;
  } else {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 400, height: 540 } });
    await page.goto(url);
    await untilPaint(page, 'replay');
    const root = await page
      .locator('a2ui-basic-column')
      .evaluateHandle((el) => el.context.dataContext.surface);
    const cases = [
      ['显示市中心全部景点', 'all'],
      ['只看博物馆', 'museum'],
    ];
    const results = [];
    for (const [query, intent] of cases) {
      const old = await revision(page);
      await page.locator('input').fill(query);
      const [r] = await Promise.all([
        page.waitForResponse((r) => r.url() === url + 'api/text', { timeout: 55000 }),
        page.getByRole('button', { name: '提交', exact: true }).click(),
      ]);
      const reply = await r.json();
      if (!r.ok()) throw Error(reply.error || '模型未返回可用结果');
      assert.equal(reply.intent, intent, '模型返回的意图与预期不一致');
      await untilPaint(page, 'text', old);
      const observation = await check(page, intent);
      assert.ok(
        await page.evaluate(
          (orig) => orig === document.querySelector('a2ui-basic-column').context.dataContext.surface,
          root,
        ),
      );
      const trace = await getTrace(page);
      assert.deepEqual(trace.messages.at(-1), reply.messages[0]);
      results.push({
        ...observation,
        modelMs: reply.model,
        total: trace.times.text,
        breakdown: trace.detail.find((t) => t.startsWith('真实文本')),
      });
      console.log(results.at(-1));
      withinBudget('真实文本 ' + intent, trace.times.text);
    }
    assert.notDeepEqual(results[0].ids, results[1].ids);
    console.log('真实文本已核对两次。录音与双工分开计时。');
  }
} catch (e) {
  console.error('验证未通过。', e.message.split('\n')[0]);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
