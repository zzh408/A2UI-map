// Opt in explicitly. Sends only two fixed Chinese speech fixtures to the
// configured STT and model. No physical microphone or user recordings.
import { synthesize, cases, speechRoute, selectSpeech } from './speech.mjs';
import { chromium } from 'playwright';
import { createApp } from '../server.mjs';
import { listen, check, untilPaint, revision, getTrace, withinBudget } from './helpers.mjs';

const server = createApp();
const url = await listen(server);
let browser;
try {
  const info = await speechRoute(url);
  if (!info.stt.ready || !info.model.ready) {
    console.log('真实转写与分类未实测，请检查转写和模型配置。');
    process.exitCode = 2;
  } else {
    console.log(
      'Windows 合成中文语音 / 真实转写与分类，物理麦克风未实测。',
      info.stt.label,
      info.model.label,
    );
    const wavs = cases.map((_, i) => synthesize(i));
    browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--mute-audio'] });
    const p = await browser.newPage({ viewport: { width: 400, height: 540 } });
    await p.goto(url);
    await untilPaint(p, 'replay');
    await selectSpeech(p, info);
    const initial = await p
      .locator('a2ui-basic-column')
      .evaluateHandle((el) => el.context.dataContext.surface);
    for (let i = 0; i < cases.length; i++) {
      const [phrase, intent] = cases[i];
      await p.evaluate(async (wav) => {
        const context = new AudioContext();
        const data = Uint8Array.from(atob(wav), (s) => s.charCodeAt(0));
        const buffer = await context.decodeAudioData(data.buffer);
        window.fixtureContext = context;
        window.fixtureEnded = false;
        navigator.mediaDevices.getUserMedia = async () => {
          await context.resume();
          const node = context.createBufferSource();
          node.buffer = buffer;
          const destination = context.createMediaStreamDestination();
          node.connect(destination);
          window.fixtureEnded = false;
          node.onended = () => {
            window.fixtureEnded = true;
          };
          node.start(context.currentTime + 0.25);
          return destination.stream;
        };
      }, wavs[i]);
      const old = await revision(p);
      const incoming = p
        .waitForRequest((r) => r.url() === url + 'api/transcribe', { timeout: 30000 })
        .catch(() => null);
      await p.locator('.record').click();
      await p
        .locator('.micbar')
        .filter({ hasText: '录音中' })
        .filter({ hasText: info.stt.label })
        .waitFor({ timeout: 5000 });
      await p.waitForFunction(() => window.fixtureEnded, null, { timeout: 10000 });
      await p.waitForTimeout(300);
      await p.getByRole('button', { name: '说完了' }).click();
      await p.waitForFunction(
        (before) => {
          const m = document.querySelector('main');
          return (
            (m.dataset.mode === 'voice' &&
              Number(m.dataset.revision) > before &&
              m.dataset.revision === m.dataset.measured) ||
            (document.querySelector('aside') &&
              !document.querySelector('form[aria-busy=true]') &&
              !document.querySelector('.micbar'))
          );
        },
        old,
        { timeout: 100000 },
      );
      if (await p.locator('aside').count())
        throw Error('手动语音失败。' + (await p.locator('aside').textContent()).slice(0, 120));
      await untilPaint(p, 'voice', old);
      const transcript = await p.locator('input').inputValue();
      const request = await incoming;
      const matches = transcript.replace(/[\s，。？！,.!?]/gu, '') === phrase;
      const map = await check(p, intent);
      if (
        !(await p.evaluate(
          (s) => s === document.querySelector('a2ui-basic-column').context.dataContext.surface,
          initial,
        ))
      )
        throw Error('意外重建了 surface');
      const trace = await getTrace(p);
      if (trace.messages.at(-1)?.updateDataModel?.value?.intent !== intent) throw Error('错误的地图消息');
      console.log(
        JSON.stringify({
          intent,
          count: map.count,
          transcriptMatches: matches,
          format: request.headers()['content-type'],
          sameSurface: true,
          total: trace.times.voice,
          details: trace.detail.find((t) => t.startsWith('真实语音')),
        }),
      );
      if (!matches) throw Error('转写和固定测试句不一致，未输出转写原文。');
      withinBudget('手动录音 ' + intent, trace.times.voice);
      await p.evaluate(() => window.fixtureContext.close());
    }
  }
} catch (e) {
  console.error(
    e.message?.startsWith('手动语音失败')
      ? e.message
      : '语音验证未通过。' + e.message?.split('\n')[0].slice(0, 90),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
