// Explicit live test, with fixed Windows speech fixtures. Never opens the
// physical microphone. Logs timings, counts and event types only.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { synthesize, cases, speechRoute, selectSpeech } from './speech.mjs';
import { createApp } from '../server.mjs';
import { listen, check, untilPaint, revision, withinBudget } from './helpers.mjs';
import WebSocket from '../vendor/ws.cjs';

let opened = 0;
const diagnostics = process.argv.includes('--diagnostics');
function observe(url, options) {
  const socket = new WebSocket(url, options);
  const show = (name, unit = '') => {
    if (diagnostics) console.log(Math.round(performance.now() - opened), name, unit);
  };
  opened = performance.now();
  const send = socket.send.bind(socket);
  socket.send = (msg, ...args) => {
    const e = JSON.parse(msg);
    if (['input.append', 'session.init', 'input.tool_result'].includes(e.type)) show(e.type);
    return send(msg, ...args);
  };
  let audio = false;
  socket.on('message', (data) => {
    try {
      const m = JSON.parse(data);
      if (
        [
          'session.created',
          'response.unit.started',
          'response.unit.committed',
          'response.tool_call.begin',
          'response.tool_call.done',
          'response.spoken.end',
          'error',
        ].includes(m.type)
      )
        show(m.type, Number.isInteger(m.unit_index) ? m.unit_index : '');
      if (m.type === 'response.tool_call.done') audio = false;
      if (m.type === 'response.spoken.delta' && !audio && m.audio) {
        show('first audio');
        audio = true;
      }
    } catch {}
  });
  return socket;
}
const server = createApp(undefined, fetch, observe);
const url = await listen(server);
let browser;
const stats = [];
try {
  const info = await speechRoute(url);
  const { realtime } = info;
  if (!realtime.ready || realtime.mode !== '全双工') {
    console.log('当前未配置全双工。');
    process.exitCode = 2;
  } else {
    const wavs = cases.map((_, i) => synthesize(i));
    browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--mute-audio'] });
    const page = await browser.newPage({ viewport: { width: 400, height: 540 } });
    page.setDefaultTimeout(18000);
    await page.addInitScript(() => {
      const clock = () => performance.now();
      const state = (window.test = {
        frames: 0,
        duplexFrames: 0,
        stops: 0,
        turns: [],
        epoch: 0,
        playing: 0,
      });
      const WS = window.WebSocket;
      window.WebSocket = class extends WS {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', ({ data }) => {
            const m = JSON.parse(data);
            if (m.type === 'onset') state.epoch = m.epoch;
            if (m.type === 'error') state.error = true;
            const t = state.turns.at(-1);
            if (!t || m.epoch <= t.before) return;
            if (m.type === 'onset') t.onset ??= clock();
            if (m.type === 'settle') t.settle ??= clock();
            if (m.type === 'result') {
              t.result ??= clock();
              t.intent = m.intent;
              t.stt = m.details?.stt;
              t.model = m.details?.model;
            }
            if (m.type === 'audio' && t.result) t.audio ??= clock();
            if (m.type === 'notice') t.notice = true;
          });
        }
        send(data) {
          if (typeof data !== 'string') {
            state.frames++;
            if (state.playing) state.duplexFrames++;
          }
          return super.send(data);
        }
      };
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = (state.ctx = new AudioContext());
        await ctx.resume();
        const dest = (state.dest = ctx.createMediaStreamDestination());
        state.stream = dest.stream;
        return dest.stream;
      };
      const proto = AudioBufferSourceNode.prototype,
        start = proto.start,
        stop = proto.stop;
      proto.start = function (at, ...args) {
        if (this.context !== state.ctx) {
          const t = state.turns.at(-1);
          if (t?.result) {
            const signal = this.buffer.getChannelData(0);
            let first = signal.findIndex((x) => Math.abs(x) > 0.004);
            if (first !== -1)
              t.voiced ??=
                clock() +
                1000 *
                  (Math.max(0, (at || 0) - this.context.currentTime) +
                    Math.max(0, first / this.buffer.sampleRate - (args[0] || 0)));
          }
          this.hasOutput = true;
          state.playing++;
          this.addEventListener('ended', () => {
            state.playing--;
          });
        }
        return start.call(this, at, ...args);
      };
      proto.stop = function (...args) {
        if (this.hasOutput) state.stops++;
        return stop.apply(this, args);
      };
      document.addEventListener(
        'click',
        (e) => {
          if (e.target.closest('.duplex-start')) state.click = e.timeStamp;
        },
        true,
      );
      window.startTurn = async (wav) => {
        const { ctx, dest } = state;
        const sound = await ctx.decodeAudioData(
          Uint8Array.from(atob(wav), (c) => c.charCodeAt(0)).buffer,
        );
        const node = ctx.createBufferSource();
        node.buffer = sound;
        node.connect(dest);
        const channel = sound.getChannelData(0);
        // SAPI appends trailing silence. Start at the last actual signal,
        // including capture, VAD, packetization, tool call and rendering.
        const last = channel.findLastIndex((x) => Math.abs(x) >= 0.005);
        if (last < 0) throw Error('no signal');
        const at = ctx.currentTime + 0.08;
        const t = {
          before: state.epoch,
          end: clock() + 80 + (1000 * (last + 1)) / sound.sampleRate,
          barge: state.playing > 0,
        };
        state.turns.push(t);
        node.start(at);
      };
    });
    await page.goto(url);
    await untilPaint(page, 'replay');
    await selectSpeech(page, info);
    const initial = await page
      .locator('a2ui-basic-column')
      .evaluateHandle((el) => el.context.dataContext.surface);
    await page.evaluate(() => {
      const state = window.test;
      new MutationObserver(() => {
        const el = document.querySelector('main'),
          t = state.turns.at(-1);
        if (el.dataset.mode === 'realtime' && el.dataset.revision === el.dataset.measured && t?.result)
          t.available ??= performance.now();
        if (document.querySelector('.duplex[data-ready=true]')) state.ready ??= performance.now();
      }).observe(document.querySelector('main'), { subtree: true, attributes: true, childList: true });
    });
    if (process.argv.includes('--warm')) {
      const wait = await page.evaluate(() => performance.now());
      await page.waitForTimeout(2200);
      console.log(
        'Explicit preconnect interval ms',
        await page.evaluate((t) => Math.round(performance.now() - t), wait),
      );
    }
    await page.locator('.duplex-start').click();
    await page.waitForFunction(
      () => window.test.ready || window.test.error || document.querySelector('aside'),
      null,
      { timeout: 22000 },
    );
    if (!(await page.evaluate(() => !!window.test.ready))) throw Error('会话未就绪');
    const connectMs = await page.evaluate(() => Math.round(window.test.ready - window.test.click));
    console.log('Live', realtime.label, 'connectMs', connectMs);
    withinBudget('双工建连', connectMs);
    for (let i = 0; i < cases.length; i++) {
      const before = await revision(page);
      await page.evaluate((wav) => window.startTurn(wav), wavs[i]);
      await page
        .waitForFunction(
          () => {
            const t = window.test.turns.at(-1);
            return t.available || t.notice || window.test.error;
          },
          null,
          { timeout: 17000 },
        )
        .catch(() => {});
      const measure = () =>
        page.evaluate(() => {
          const t = window.test.turns.at(-1);
          const times = {};
          for (const k of ['onset', 'settle', 'result', 'available', 'audio', 'voiced'])
            times[k] = t[k] ? Math.round(t[k] - t.end) : null;
          return {
            ...times,
            stt: t.stt,
            model: t.model,
            barge: t.barge,
            notice: !!t.notice,
            intent: t.intent,
            frames: window.test.frames,
            duplexFrames: window.test.duplexFrames,
            stops: window.test.stops,
          };
        });
      const seen = await measure();
      if (!seen.available || seen.intent !== cases[i][1]) {
        console.log('incomplete', JSON.stringify(seen));
        throw Error('未确认当前轮地图');
      }
      await untilPaint(page, 'realtime', before);
      const map = await check(page, cases[i][1]);
      assert.ok(
        await page.evaluate(
          (h) => h === document.querySelector('a2ui-basic-column').context.dataContext.surface,
          initial,
        ),
      );
      await page
        .waitForFunction(() => window.test.turns.at(-1).voiced || window.test.error, null, {
          timeout: 4700,
        })
        .catch(() => {});
      // Begin barge-in within the first audible chunk, before a short
      // response can finish during the input fixture's own lead-in.
      await page.waitForTimeout(i === 0 ? 60 : 850);
      const row = { ...(await measure()), count: map.count };
      stats.push(row);
      console.log(JSON.stringify(row));
      withinBudget('话尾到地图 ' + row.intent, row.available);
      if (row.voiced != null) withinBudget('话尾到有声播报 ' + row.intent, row.voiced);
    }
    await page.locator('.end-call').click();
    await page.waitForFunction(() =>
      window.test.stream.getTracks().every((t) => t.readyState === 'ended'),
    );
    console.log('released', true, 'interruptions', await page.evaluate(() => window.test.stops));
    if (
      !stats.every((t) => t.audio != null && t.voiced != null) ||
      stats.at(-1).duplexFrames === 0 ||
      !stats[1].barge ||
      !stats[1].stops
    )
      throw Error('未确认播报或打断');
  }
} catch (e) {
  console.error(
    'Live duplex test did not pass.',
    e.name,
    stats.length,
    e.stack
      ?.split('\n')
      .find((s) => s.includes('duplex-live.mjs:'))
      ?.split('duplex-live.mjs:')
      .pop()
      ?.slice(0, 12),
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
