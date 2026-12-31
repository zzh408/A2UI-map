import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { createApp } from '../server.mjs';
import { listen, check, untilPaint, getTrace, filter, revision } from './helpers.mjs';

// This isolated test injects a sequenced HTTP transport. Nothing in the
// shipped application implements a model substitute or a keyword classifier.
export async function exerciseTransport(browser) {
  const config = {
    MODEL_PROVIDER: 'openai',
    MODEL_NAME: 'gpt-6-luna',
    MODEL_API_KEY: 'fixture-text-only',
    STT_PROVIDER: 'openai',
    STT_MODEL: 'gpt-transcribe',
    STT_API_KEY: 'fixture-speech-only',
  };
  const events = new EventEmitter();
  const requests = [];
  let release;
  const blocked = new Promise((r) => {
    release = r;
  });
  const queue = [
    'museum',
    'all',
    'blocked',
    'museum',
    'unknown',
    'invalid',
    'failure',
    'stt',
    'all',
    'blocked2',
  ];
  let bytes = 0;
  const transport = async (url, opts) => {
    const response = queue.shift();
    if (url.endsWith('/audio/transcriptions')) {
      assert.equal(response, 'stt');
      assert.equal(opts.body.get('languages[]'), 'zh');
      bytes = opts.body.get('file').size;
      return Response.json({ text: '显示市中心全部景点' });
    }
    const text = JSON.parse(opts.body).messages[1].content;
    requests.push(text);
    if (response === 'blocked') {
      events.emit('delayed');
      await blocked;
    }
    if (response === 'blocked2') {
      events.emit('delayed2');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (response === 'failure') return new Response(config.MODEL_API_KEY, { status: 429 });
    const value =
      response === 'invalid'
        ? { intent: 'all', script: 'bad' }
        : { intent: response?.startsWith('blocked') ? 'all' : response };
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }],
    });
  };
  const server = createApp(config, transport);
  const url = await listen(server);
  const ctx = await browser.newContext({ viewport: { width: 400, height: 540 } });
  try {
    const p = await ctx.newPage();
    p.setDefaultTimeout(5600);
    // Force delivery of the earlier response even though the app aborts it.
    // Browsers differ on whether aborting closes the loopback TCP connection.
    await p.addInitScript(() => {
      const original = window.fetch.bind(window);
      let count = 0;
      window.fetch = async (url, opts) => {
        if (url !== '/api/text' || ++count !== 3) return original(url, opts);
        opts.signal.addEventListener('abort', () => {
          window.cancelRequested = true;
        });
        const late = await original(url, { ...opts, signal: undefined });
        await late.clone().text();
        window.lateArrived = true;
        return late;
      };
    });
    await p.goto(url);
    await untilPaint(p, 'replay');
    const submit = async (text) => {
      await p.locator('input').fill(text);
      await p.locator('.submit').click();
    };
    for (const [q, intent] of [
      ['只看博物馆', 'museum'],
      ['显示市中心全部景点', 'all'],
    ]) {
      const before = await revision(p);
      await submit(q);
      await untilPaint(p, 'text', before);
      await check(p, intent);
    }
    const delayed = once(events, 'delayed');
    await submit('早发');
    await delayed;
    const previous = await revision(p);
    await submit('后发');
    await untilPaint(p, 'text', previous);
    release();
    await p.waitForFunction(() => window.lateArrived && window.cancelRequested);
    await p.waitForTimeout(140);
    await check(p, 'museum');
    assert.equal(await revision(p), previous + 2);
    const stable = await revision(p);
    for (const reason of ['没能识别', '无效意图', '429']) {
      await submit('测试异常');
      await p.locator('aside').filter({ hasText: reason }).waitFor();
      assert.equal(await revision(p), stable);
      await check(p, 'museum');
    }
    await p.locator('.record').click();
    const done = p.getByRole('button', { name: '说完了' });
    await done.waitFor();
    await p.waitForTimeout(640);
    assert.equal(queue[0], 'stt');
    await done.click();
    await untilPaint(p, 'voice', stable);
    await check(p, 'all');
    assert.ok(bytes > 100);
    assert.equal(requests.at(-1), '显示市中心全部景点');
    assert.equal(await p.locator('input').inputValue(), requests.at(-1));
    const trace = await getTrace(p);
    assert.match(
      trace.detail.join(' '),
      /封装 [\d.]+ ms · 上传 [\d.]+ ms · 转写 [\d.]+ ms · 模型 [\d.]+ ms · A2UI 处理与渲染 [\d.]+ ms/,
    );
    for (const key of [config.MODEL_API_KEY, config.STT_API_KEY]) {
      assert.ok(!JSON.stringify(trace).includes(key));
      assert.ok(!(await p.content()).includes(key));
    }
    const delayed2 = once(events, 'delayed2');
    await submit('等待时手动筛选');
    await delayed2;
    await filter(p);
    await p.waitForTimeout(420);
    await check(p, 'museum');
    assert.equal(queue.length, 0);
    console.log(
      'Fixture only: manual audio to transcript to intent, two text intents, stale responses and failures checked.',
    );
  } finally {
    release();
    await ctx.close();
    server.closeAllConnections();
    server.close();
  }
}
