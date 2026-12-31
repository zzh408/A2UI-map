// Browser and real loopback WebSocket. All upstream messages come from a
// local fixture. No test config or simulated provider is reachable via the UI.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import WebSocket from '../vendor/ws.cjs';
import { createApp } from '../server.mjs';
import { listen, untilPaint, check, filter, revision, getTrace } from './helpers.mjs';

const channel = process.argv.find((a) => a.startsWith('--channel='))?.slice(10);
const recording = process.argv.includes('--record');
const credential = 'fixture-local-duplex-only';
const report = {
  utc: new Date().toISOString(),
  scope: '浏览器模拟麦克风与本机模拟供应商，仅验证协议和交互。没有真实云调用。',
  native: {},
  physicalMic: '未实测',
  physicalSpeaker: '未实测',
  liveProviders: '未实测',
  realLatency: '未实测',
};
const browser = await chromium.launch({
  channel,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio'],
});
report.browser = (channel || 'Chromium') + ' ' + browser.version();
const errors = [];
async function waitFor(test, description, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (test()) return;
    await delay(20);
  }
  throw Error('Timeout: ' + description);
}
async function open(url, deny = false) {
  const context = await browser.newContext({ viewport: { width: 400, height: 540 } });
  const p = await context.newPage();
  p.setDefaultTimeout(6000);
  p.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text().slice(0, 150));
  });
  p.on('pageerror', (e) => errors.push(e.message.slice(0, 150)));
  p.on('request', (r) => {
    if (!r.url().startsWith(url) && !r.url().startsWith('blob:'))
      errors.push('unexpected network request');
  });
  p.on('websocket', (ws) => {
    if (ws.url() !== url.replace('http:', 'ws:') + 'api/realtime') errors.push('unexpected socket');
  });
  await p.addInitScript((deny) => {
    const stats = (window.audioProbe = {
      sources: [],
      tracks: [],
      requests: 0,
      stops: 0,
      wsCount: 0,
      onsets: 0,
    });
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (opts) => {
      stats.requests++;
      if (deny) throw new DOMException('fixture', 'NotAllowedError');
      const stream = await get(opts);
      stats.tracks.push(...stream.getTracks());
      if (window.holdMic)
        await new Promise((resolve) => {
          window.releaseMic = resolve;
        });
      return stream;
    };
    const start = AudioBufferSourceNode.prototype.start;
    const stop = AudioBufferSourceNode.prototype.stop;
    AudioBufferSourceNode.prototype.start = function (...args) {
      stats.sources.push(this);
      return start.apply(this, args);
    };
    AudioBufferSourceNode.prototype.stop = function (...args) {
      stats.stops++;
      return stop.apply(this, args);
    };
    const WS = window.WebSocket;
    window.WebSocket = class extends WS {
      constructor(...args) {
        super(...args);
        stats.wsCount++;
        this.addEventListener('message', (e) => {
          if (JSON.parse(e.data).type === 'onset') stats.onsets++;
        });
      }
    };
  }, deny);
  await p.goto(url);
  await untilPaint(p, 'replay');
  await p.locator('.duplex-start[title*="·"]').waitFor();
  return p;
}
async function screen(p, width) {
  if (!recording) return;
  mkdirSync('output/playwright', { recursive: true });
  // An external caption keeps simulated-provider screenshots clearly marked.
  const height = width === 400 ? 540 : 640;
  await p.setViewportSize({ width, height: height + 60 });
  const label = await p.addStyleTag({
    content:
      'body::before { content:"协议测试 · 模拟麦克风和上游响应 · 未调用云端"; position:fixed; top:5px; left:0; width:100%; text-align:center; font-size:12px; color:#824300; font-weight:bold }',
  });
  await p.screenshot({ path: 'output/playwright/duplex-' + width + '.png' });
  await label.evaluate((e) => e.remove());
  await p.setViewportSize({ width, height });
}
async function verifyHeader(p) {
  assert.ok(
    await p.locator('header').evaluate((e) => {
      const btn = e.querySelector('.duplex-start'),
        r = btn.getBoundingClientRect();
      const all = Array.from(e.children).map((x) => x.getBoundingClientRect());
      return (
        e.scrollWidth <= e.clientWidth &&
        r.height >= 26 &&
        btn.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) &&
        all.slice(1).every((element, i) => element.left >= all[i].right - 0.1) &&
        all.at(-1).right <= e.getBoundingClientRect().right
      );
    }),
  );
}
async function end(p) {
  await p.locator('.end-call').click();
  await p.locator('.record').waitFor();
  await p.waitForFunction(
    () =>
      window.audioProbe.tracks.length && window.audioProbe.tracks.every((t) => t.readyState === 'ended'),
  );
}
async function blankAndDenied() {
  for (const state of ['blank', 'denied', 'cancelled']) {
    let connects = 0;
    const app = createApp(
      state === 'blank' ? {} : { MODELBEST_API_KEY: credential },
      () => {
        throw Error();
      },
      () => {
        connects++;
        throw Error();
      },
    );
    const p = await open(await listen(app), state === 'denied');
    try {
      await verifyHeader(p);
      await filter(p);
      if (state === 'cancelled')
        await p.evaluate(() => {
          window.holdMic = true;
        });
      await p.locator('.duplex-start').click();
      if (state === 'cancelled') {
        await p.waitForFunction(() => !!window.releaseMic);
        await p.locator('.end-call').click();
        await p.evaluate(() => window.releaseMic());
        await p.waitForFunction(() => window.audioProbe.tracks.every((t) => t.readyState === 'ended'));
      } else {
        await p
          .locator('aside')
          .filter({ hasText: state === 'blank' ? 'MODELBEST_API_KEY' : '麦克风权限' })
          .waitFor();
      }
      assert.equal(await p.evaluate(() => window.audioProbe.requests), state === 'blank' ? 0 : 1);
      assert.equal(await p.evaluate(() => window.audioProbe.wsCount), 0);
      assert.equal(connects, 0);
      await check(p, 'museum');
      report[state] = 'PASS';
    } finally {
      await p.context().close();
      app.closeAllConnections();
      app.close();
    }
  }
}
async function native(provider) {
  const mini = provider === 'minicpm',
    qwen = provider === 'qwen';
  const env = {
    REALTIME_PROVIDER: provider,
    REALTIME_VAD_RMS: '0.2',
    MODELBEST_API_KEY: credential,
    OPENAI_REALTIME_API_KEY: credential,
    DASHSCOPE_API_KEY: credential,
    QWEN_WORKSPACE_ID: 'test-space',
  };
  const wss = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const frameType = mini ? 'input.append' : 'input_audio_buffer.append';
  let socket,
    upstream,
    auth,
    disconnect = false;
  const log = [];
  function emit(type, data = {}) {
    socket.send(JSON.stringify({ type, ...data }));
  }
  const by = (type) => log.filter((x) => x.type === type);
  const frames = () => by(frameType).length;
  const pcm = (e) => Buffer.from(mini ? e.input.audio_base64 : e.audio, 'base64');
  wss.on('connection', (ws, req) => {
    socket = ws;
    auth = req.headers.authorization;
    ws.on('close', () => {
      disconnect = true;
    });
    if (!mini) emit('session.created');
    ws.on('message', (raw) => {
      const obj = JSON.parse(raw);
      log.push(obj);
      if (obj.type === 'session.init') emit('session.created');
      if (obj.type === 'session.update') emit('session.updated');
    });
  });
  const app = createApp(
    env,
    () => {
      throw Error('Native routes must not use HTTP');
    },
    (url, options) => {
      upstream = { url, options };
      return new WebSocket('ws://127.0.0.1:' + wss.address().port, options);
    },
  );
  const url = await listen(app);
  const p = await open(url);
  const result = {};
  const saveResult = async (intent, w = 400) => {
    const r = await check(p, intent, w);
    await verifyHeader(p);
    (result.states ??= []).push(r);
  };
  try {
    const original = await p
      .locator('a2ui-basic-column')
      .evaluateHandle((el) => el.context.dataContext.surface);
    const status = await (await fetch(url + 'api/status')).json();
    assert.equal(status.realtime.ready, true);
    assert.equal(status.realtime.mode, '全双工');
    assert.ok(!JSON.stringify(status).includes(credential));
    // Chrome releases generate different fake-device beeps. Use a stable
    // sub-threshold microphone input for MiniCPM's manual-interrupt case.
    // The separate miniAutomatic case drives above-threshold interruption.
    if (mini) await controlledMic(p);
    await p.getByRole('button', { name: '全双工' }).click();
    await p.locator('.duplex[data-ready=true]').waitFor();
    if (mini) await level(p, 0.02);
    await waitFor(() => frames() >= (mini ? 1 : 4), 'microphone to upstream');
    assert.equal(auth, 'Bearer ' + credential);
    assert.ok(!upstream.url.includes(credential));
    assert.equal(upstream.options.followRedirects, false);
    const attempts = await p.evaluate(() => [
      window.audioProbe.wsCount,
      window.audioProbe.requests,
      window.audioProbe.tracks[0].readyState,
    ]);
    assert.deepEqual(attempts, [1, 1, 'live']);
    assert.equal(log[0].type, mini ? 'session.init' : 'session.update');
    const declaration = mini
      ? log[0].payload.system.tools[0].function
      : qwen
        ? log[0].session.tools[0].function
        : log[0].session.tools[0];
    assert.equal(declaration.name, 'filter_places');
    assert.deepEqual(declaration.parameters.properties.intent.enum, ['all', 'museum', 'unknown']);
    const packetSize = mini ? 64000 : qwen ? 1280 : 1920;
    assert.equal(pcm(by(frameType)[0]).length, packetSize);
    result.frameBytes = packetSize;
    const start = (id) => emit('response.created', { response: { id } });
    const finish = (id) => emit('response.done', { response: { id, status: 'completed' } });
    const turn = (id, intent, params = {}) => {
      const name = 'filter_places',
        args = JSON.stringify({ intent, ...params });
      if (mini) {
        const input_id = by(frameType).at(-1).input.input_id;
        emit('response.unit.started', { input_id, unit_index: 1 });
        emit('response.tool_call.begin', { tool_call_id: id, unit_index: 1 });
        emit('response.tool_call.done', {
          tool_call_id: id,
          unit_index: 1,
          call: { name, arguments: args },
        });
        return;
      }
      emit('input_audio_buffer.speech_started');
      emit('input_audio_buffer.speech_stopped');
      start(id);
      emit('response.function_call_arguments.done', {
        response_id: id,
        call_id: 'call-' + id,
        name,
        arguments: args,
      });
      finish(id);
    };
    const duration = 3.5;
    function play(id) {
      const rate = 24000;
      // Test-only synthetic data, no microphone content or music is saved.
      const b = Buffer.alloc(rate * (mini ? 4 : 2) * duration);
      if (mini) {
        b.writeFloatLE(0.03125, 0);
        emit('response.spoken.delta', { unit_index: 1, audio: b.toString('base64'), sample_rate: rate });
      } else {
        b.writeInt16LE(1024, 0);
        emit(qwen ? 'response.audio.delta' : 'response.output_audio.delta', {
          response_id: id,
          delta: b.toString('base64'),
        });
      }
    }
    turn('first', 'museum');
    await untilPaint(p, 'realtime');
    await saveResult('museum');
    const ackType = mini ? 'input.tool_result' : 'conversation.item.create';
    await waitFor(() => by(ackType).length === 1, 'tool response');
    const output = by(ackType)[0];
    assert.deepEqual(JSON.parse(mini ? output.content : output.item.output), {
      ok: true,
      reply: '已显示3处博物馆。',
    });
    if (!mini) {
      assert.equal(by('response.create').length, 1);
      start('answer');
    }
    play('answer');
    await p.waitForFunction(() => window.audioProbe.sources.length === 1);
    const startCount = frames();
    await waitFor(() => frames() >= startCount + (mini ? 1 : 5), 'simultaneous uplink during playback');
    assert.ok(
      await p.evaluate(() => {
        const node = window.audioProbe.sources[0];
        return (
          node.context.state === 'running' &&
          node.buffer.sampleRate === 24000 &&
          node.buffer.duration > 3 &&
          Math.abs(node.buffer.getChannelData(0)[0] - 0.03125) < 0.0001 &&
          window.audioProbe.tracks[0].readyState === 'live' &&
          !window.audioProbe.stops
        );
      }),
    );
    result.uplinkDuringPlayback = frames() - startCount;
    await p.locator('.duplex').filter({ hasText: '播报中' }).waitFor();
    if (qwen) await screen(p, 400);
    await p.setViewportSize({ width: 480, height: 640 });
    await p.locator('select').selectOption('480');
    await saveResult('museum', 480);
    if (qwen) await screen(p, 480);
    const old = await revision(p);
    if (mini) {
      await p.getByRole('button', { name: '打断' }).click();
      play('answer');
      emit('response.tool_call.done', {
        unit_index: 1,
        tool_call_id: 'stale',
        call: { name: 'filter_places', arguments: { intent: 'all' } },
      });
      await p.waitForFunction(() => window.audioProbe.stops === 1);
      await delay(220);
      assert.equal(await revision(p), old);
      assert.equal(await p.evaluate(() => window.audioProbe.sources.length), 1);
      await filter(p);
      await saveResult('all', 480);
    } else {
      emit('input_audio_buffer.speech_started');
      await p.waitForFunction(() => window.audioProbe.stops === 1);
      play('answer');
      finish('answer');
      emit('input_audio_buffer.speech_stopped');
      start('second');
      emit('response.function_call_arguments.done', {
        response_id: 'second',
        call_id: 'call-second',
        name: 'filter_places',
        arguments: '{"intent":"all"}',
      });
      finish('second');
      await untilPaint(p, 'realtime', old);
      await saveResult('all', 480);
      assert.equal(await p.evaluate(() => window.audioProbe.sources.length), 1);
      const safe = await revision(p);
      turn('bad', 'museum', { coordinates: [1, 2] });
      await p.locator('aside').filter({ hasText: '工具参数无效' }).waitFor();
      assert.equal(await revision(p), safe);
      await saveResult('all', 480);
      emit('input_audio_buffer.speech_started');
      emit('input_audio_buffer.speech_stopped');
      start('delayed');
      await filter(p);
      await waitFor(() => by('response.cancel').length === 1, 'manual filter cancels provider response');
      emit('response.function_call_arguments.done', {
        response_id: 'delayed',
        call_id: 'late',
        name: 'filter_places',
        arguments: '{"intent":"all"}',
      });
      finish('delayed');
      await delay(150);
      await saveResult('museum', 480);
      turn('again', 'all');
      await untilPaint(p, 'realtime', safe);
      await saveResult('all', 480);
    }
    assert.ok(
      await p.evaluate(
        (sf) => sf === document.querySelector('a2ui-basic-column').context.dataContext.surface,
        original,
      ),
    );
    const trace = await getTrace(p);
    assert.equal(trace.messages.filter((m) => m.createSurface).length, 1);
    assert.equal(trace.messages.filter((m) => m.updateComponents).length, 1);
    assert.equal(trace.times.voice, '未实测');
    assert.equal(trace.times.text, '未实测');
    assert.match(trace.times.realtime, /ms$/);
    assert.ok(!JSON.stringify(trace).includes(credential));
    assert.ok(!(await p.content()).includes(credential));
    assert.ok(by(frameType).every((e) => pcm(e).length === packetSize));
    result.hasNonzeroSamples = by(frameType).some((e) => pcm(e).some((v) => v !== 0));
    assert.ok(result.hasNonzeroSamples);
    result.interruption = mini
      ? '手动打断，忽略旧音频与迟到工具调用'
      : 'VAD 起声打断，手动筛选取消旧响应';
    result.surfaceRetained = true;
    if (provider === 'openai') {
      socket.close();
      await p.locator('aside').filter({ hasText: '实时服务已断开' }).waitFor();
      await p.waitForFunction(() => window.audioProbe.tracks.every((t) => t.readyState === 'ended'));
    } else await end(p);
    await waitFor(() => disconnect, 'upstream socket closed');
    result.micReleased = true;
    result.websocketClosed = true;
    assert.equal(await p.locator('.record').count(), 1);
    report.native[provider] = result;
    console.log(
      provider,
      'PASS, local protocol fixture. Packet bytes',
      packetSize,
      'received during playback',
      result.uplinkDuringPlayback,
    );
  } catch (e) {
    console.error(
      provider,
      'diagnostics:',
      (await p.locator('aside,.duplex').allTextContents()).join(' ').slice(0, 180),
      errors,
      log.slice(0, 3).map((m) => m.type),
    );
    throw e;
  } finally {
    await p.context().close();
    socket?.terminate();
    wss.close();
    app.closeAllConnections();
    app.close();
  }
}
// A switchable, non-musical test source permits exact onset/quiet transitions
// through the actual AudioWorklet, relay and local energy detector.
async function controlledMic(p) {
  await p.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      window.audioProbe.requests++;
      const context = new AudioContext();
      await context.resume();
      const node = context.createConstantSource();
      node.offset.value = 0;
      const dest = context.createMediaStreamDestination();
      node.connect(dest);
      node.start();
      window.testInput = { context, node };
      window.audioProbe.tracks.push(...dest.stream.getTracks());
      return dest.stream;
    };
  });
}
async function level(p, value) {
  await p.evaluate((v) => {
    window.testInput.node.offset.value = v;
  }, value);
}
async function miniAutomatic() {
  const wss = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  let endpoint;
  const units = [],
    feedback = [];
  const emit = (type, data = {}) => endpoint.send(JSON.stringify({ type, ...data }));
  wss.on('connection', (ws) => {
    endpoint = ws;
    ws.on('message', (msg) => {
      const event = JSON.parse(msg);
      if (event.type === 'session.init') emit('session.created');
      if (event.type === 'input.append') units.push(event.input);
      if (event.type === 'input.tool_result') feedback.push(event);
    });
  });
  const app = createApp(
    { MODELBEST_API_KEY: credential, REALTIME_SILENCE_MS: '240' },
    undefined,
    (_url, opts) => new WebSocket('ws://127.0.0.1:' + wss.address().port, opts),
  );
  const p = await open(await listen(app));
  try {
    await controlledMic(p);
    await p.locator('.duplex-start').click();
    await p.locator('.duplex[data-ready=true]').waitFor();
    await level(p, 0.3);
    await p.waitForFunction(() => window.audioProbe.onsets === 1);
    await level(p, 0);
    await p.locator('.duplex').filter({ hasText: '处理中' }).waitFor();
    const withSpeech = () =>
      units.find((u) => Buffer.from(u.audio_base64, 'base64').some((b) => b !== 0));
    await waitFor(withSpeech, 'first non-silent microphone input');
    const sendTool = (unit, id, intent) => {
      emit('response.tool_call.done', {
        unit_index: unit,
        tool_call_id: id,
        call: { name: 'filter_places', arguments: { intent } },
      });
    };
    emit('response.unit.started', { unit_index: 1, input_id: withSpeech().input_id });
    sendTool(1, 'map', 'museum');
    await untilPaint(p, 'realtime');
    await check(p, 'museum');
    // A fully silent leading unit must not schedule playback. Follow it
    // with a nonzero PCM probe so barge-in actually has sound to stop.
    emit('response.spoken.delta', { unit_index: 1, audio: Buffer.alloc(9600).toString('base64') });
    const probe = Buffer.alloc(24000 * 4 * 3);
    probe.writeFloatLE(0.03125, 0);
    emit('response.spoken.delta', { unit_index: 1, audio: probe.toString('base64') });
    await p.waitForFunction(() => window.audioProbe.sources.length === 1);
    await level(p, 0.3);
    await p.waitForFunction(() => window.audioProbe.stops === 1);
    await level(p, 0);
    sendTool(1, 'delayed', 'all');
    await waitFor(() => feedback.length >= 2, 'stale call feedback');
    assert.equal(JSON.parse(feedback.at(-1).content).ok, false);
    await check(p, 'museum');
    const old = await revision(p);
    await p.locator('.duplex').filter({ hasText: '处理中' }).waitFor();
    const at = units.length;
    await waitFor(() => units.length > at, 'new unit after interruption');
    emit('response.unit.started', { unit_index: 2, input_id: units.at(-1).input_id });
    sendTool(2, 'new', 'all');
    await untilPaint(p, 'realtime', old);
    await check(p, 'all');
    await end(p);
    report.miniAutomatic = 'PASS，受控音量升高打断、过期工具拒绝，后续新轮次恢复 10 处';
  } finally {
    await p.context().close();
    endpoint?.terminate();
    wss.close();
    app.closeAllConnections();
    app.close();
  }
}
async function deepseek() {
  const calls = [],
    wavs = [];
  const intents = ['museum', 'all', 'museum'];
  const send = async (url, opts) => {
    const kind = url.split('/').at(-1);
    calls.push(kind);
    if (kind === 'asr') {
      const bytes = Buffer.from(await opts.body.get('file').arrayBuffer());
      wavs.push([
        bytes.toString('ascii', 0, 4),
        bytes.readUInt32LE(24),
        bytes.readUInt16LE(34),
        bytes.length,
      ]);
      return Response.json({ text: '测试转写' });
    }
    if (kind === 'tts') {
      const probe = Buffer.alloc(24000 * 2 * 3);
      for (let i = 0; i < probe.length; i += 4800) probe.writeInt16LE(1024, i);
      return new Response(probe, { headers: { 'Content-Type': 'audio/pcm' } });
    }
    return Response.json({
      choices: [
        { finish_reason: 'stop', message: { content: JSON.stringify({ intent: intents.shift() }) } },
      ],
    });
  };
  let configured = false;
  const app = createApp(
    () =>
      configured
        ? {
            REALTIME_PROVIDER: 'deepseek',
            MODEL_PROVIDER: 'deepseek',
            STT_PROVIDER: 'deepseek',
            DEEPSEEK_API_KEY: credential,
            SEGMENT_TTS: 'deepseek',
            REALTIME_SILENCE_MS: '240',
          }
        : { REALTIME_PROVIDER: 'deepseek', STT_PROVIDER: 'openai' },
    send,
    () => {
      throw Error('Must use file ASR');
    },
  );
  const p = await open(await listen(app));
  try {
    await verifyHeader(p);
    // The old page loaded before .env was edited. Capture must pick up the
    // new route in this tab without a page reload or server restart.
    configured = true;
    await p.locator('.record').click();
    await p.locator('.micbar').filter({ hasText: '录音中' }).filter({ hasText: 'DeepSeek' }).waitFor();
    assert.ok(await p.locator('.duplex-start').isDisabled());
    await delay(700);
    await p.getByRole('button', { name: '说完了' }).click();
    await untilPaint(p, 'voice');
    await check(p, 'museum');
    assert.deepEqual(calls, ['asr', 'completions']);
    assert.equal(await p.locator('input').inputValue(), '测试转写');
    const manual = (await getTrace(p)).times.voice;
    await controlledMic(p);
    await p.getByRole('button', { name: '分段语音' }).click();
    await p.locator('.duplex[data-ready=true]').waitFor();
    const old = await revision(p);
    await level(p, 0.35);
    await p.waitForFunction(() => window.audioProbe.onsets === 1);
    await level(p, 0);
    await untilPaint(p, 'realtime', old);
    await check(p, 'all');
    await p.waitForFunction(() => window.audioProbe.sources.length > 0);
    const second = await revision(p);
    await level(p, 0.4);
    await p.waitForFunction(() => window.audioProbe.stops > 0);
    await level(p, 0);
    await untilPaint(p, 'realtime', second);
    await check(p, 'museum');
    const trace = await getTrace(p);
    assert.equal(trace.times.voice, manual);
    assert.match(trace.times.realtime, /ms$/);
    assert.ok(
      trace.detail.some((t) => t.includes('分段语音') && t.includes('转写') && t.includes('模型')),
    );
    await end(p);
    assert.deepEqual(calls, [
      'asr',
      'completions',
      'asr',
      'completions',
      'tts',
      'asr',
      'completions',
      'tts',
    ]);
    assert.ok(
      wavs.every(
        ([id, rate, bits, length]) => id === 'RIFF' && rate === 16000 && bits === 16 && length > 1000,
      ),
    );
    await p.getByRole('button', { name: '回听' }).waitFor();
    report.deepseek = {
      mode: '分段语音，模拟 ASR / 意图 / 流式合成接口',
      calls,
      wavBytes: wavs.map((w) => w.at(-1)),
      inputFormat: 'mono PCM16 16 kHz WAV',
      manualAndRealtimeSeparate: true,
      speechInterrupted: true,
      states: ['museum', 'all', 'museum'],
      micReleased: true,
    };
    console.log('DeepSeek segmented voice PASS, manual WAV, two segments, streamed fixture interrupted.');
  } catch (e) {
    console.error(
      'DeepSeek fixture diagnostics:',
      calls,
      await p.locator('aside,.duplex').allTextContents(),
      errors,
    );
    throw e;
  } finally {
    await p.context().close();
    app.closeAllConnections();
    app.close();
  }
}
async function assisted() {
  const app = createApp(
    {
      SPEECH_ACCELERATION: 'windows',
      MODEL_PROVIDER: 'deepseek',
      STT_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: credential,
      MODELBEST_API_KEY: credential,
    },
    () => assert.fail('no external requests'),
  );
  const p = await open(await listen(app));
  try {
    const original = await p
      .locator('a2ui-basic-column')
      .evaluateHandle((el) => el.context.dataContext.surface);
    await filter(p);
    await check(p, 'museum');
    for (const w of [400, 480]) {
      await p.setViewportSize({ width: w, height: w === 400 ? 540 : 640 });
      await p.locator('select').selectOption(String(w));
      for (const [mode, next] of [
        ['windows', 'MiniCPM'],
        ['cloud', '本机 + DeepSeek'],
      ]) {
        await verifyHeader(p);
        await p.locator('[data-speech="' + mode + '"]').click();
        await p.locator('.duplex-start[title*="' + next + '"]').waitFor();
        await p.getByRole('button', { name: '关闭提示' }).click();
        await check(p, 'museum', w);
        assert.ok(
          await p.evaluate(
            (s) => s === document.querySelector('a2ui-basic-column').context.dataContext.surface,
            original,
          ),
        );
      }
    }
    await p.addScriptTag({
      content: readFileSync('src/opus.mjs', 'utf8').replace('export async', 'async'),
    });
    const ok = await p.evaluate(async () => {
      if (!window.AudioEncoder) return 'unavailable';
      for (const n of [48000, 98001, 12001]) {
        const x = Float32Array.from(
          { length: n },
          (_, i) => 0.3 * Math.sin((2 * Math.PI * 260 * i) / 48000),
        );
        const file = await oggOpus(x);
        const r = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await file.arrayBuffer());
        if (
          Math.abs(r.length - n) > 1 ||
          file.size > n / 4 ||
          Math.max(...r.getChannelData(0).subarray(2000, 4000)) < 0.1
        )
          return false;
      }
      return true;
    });
    assert.notEqual(ok, false);
    report.modeSwitch = { sameSurface: true, sizes: [400, 480], oggRoundTrip: ok };
    console.log('Windows / cloud mode switch, retained museum surface PASS; Ogg round-trip', ok);
  } finally {
    await p.context().close();
    app.closeAllConnections();
    app.close();
  }
}
try {
  await assisted();
  await blankAndDenied();
  for (const provider of ['qwen', 'minicpm', 'openai']) await native(provider);
  await miniAutomatic();
  await deepseek();
  assert.deepEqual(errors, []);
  if (recording) writeFileSync('checks/duplex.json', JSON.stringify(report, null, 2));
  console.log(report.browser, 'PASS. Local simulations only.');
} finally {
  await browser.close();
}
