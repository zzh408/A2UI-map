import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import WebSocket from '../vendor/ws.cjs';
import { createApp } from '../server.mjs';
import { realtimeRoute, realtimeStatus } from '../realtime/config.mjs';
import { validIntent, createNative, sessionMessage } from '../realtime/native.mjs';
import { createSegments } from '../realtime/segments.mjs';
import { classify, configStatus, transcribe } from '../providers.mjs';
import { listen } from './helpers.mjs';
import { createSpeech } from '../windows-speech.mjs';

const blank = parseEnv(readFileSync('.env.example', 'utf8'));
const sample = 'fixture-speech-auth';
const mini = { REALTIME_PROVIDER: 'minicpm', MODELBEST_API_KEY: sample };
const qwen = { REALTIME_PROVIDER: 'qwen', DASHSCOPE_API_KEY: sample, QWEN_WORKSPACE_ID: 'space-6' };
const ga = { REALTIME_PROVIDER: 'openai', OPENAI_REALTIME_API_KEY: sample };
const ds = { REALTIME_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: sample };
const answer = (intent) =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ intent }) } }],
  });
const packet = (n = 0) => {
  const b = Buffer.alloc(1280);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(n, i);
  return b;
};
function harness() {
  const events = [];
  let epoch = 0;
  const h = {
    send: (msg) => events.push(msg),
    epoch: () => epoch,
    onset() {
      epoch++;
      events.push({ type: 'onset' });
    },
    settle() {
      events.push({ type: 'settle' });
    },
    note: (message) => events.push({ type: 'notice', message }),
    failure: (message) => events.push({ type: 'error', message }),
    ready: () => events.push({ type: 'ready' }),
    commit(intent, details) {
      events.push({ type: 'result', intent, details });
      return '已更新地图。';
    },
    speak: (text) => events.push({ type: 'speak', text }),
    audio: (pcm, rate) => events.push({ type: 'audio', pcm, rate }),
  };
  return { events, h, by: (type) => events.filter((m) => m.type === type) };
}
test('template is blank. Realtime, text and STT are independent with no fallback', () => {
  assert.equal(blank.REALTIME_PROVIDER, 'minicpm');
  for (const [k, v] of Object.entries(blank)) if (k.endsWith('_API_KEY')) assert.equal(v, '');
  for (const p of ['minicpm', 'qwen', 'openai', 'compatible', 'deepseek', 'pipeline', 'other'])
    assert.equal(realtimeStatus({ ...blank, REALTIME_PROVIDER: p }).ready, false);
  assert.equal(realtimeStatus({ ...blank, ...mini }).ready, true);
  assert.equal(realtimeStatus({ ...blank, ...ds }).mode, '分段语音');
  assert.equal(realtimeStatus({ ...blank, ...mini, REALTIME_PROVIDER: 'qwen' }).ready, false);
  assert.equal(realtimeStatus({ ...blank, ...ds, REALTIME_PROVIDER: 'pipeline' }).ready, false);
  assert.equal(configStatus({ ...blank, ...ds }).model.ready, false);
  assert.equal(configStatus({ ...blank, ...mini }).stt.ready, false);
  assert.equal(realtimeStatus({ ...blank, ...ga, REALTIME_MAX_SECONDS: '0' }).ready, false);
  for (const cfg of [mini, ga, qwen, ds])
    assert.doesNotMatch(JSON.stringify(realtimeStatus(cfg)), /fixture|wss|space-6|api\.deepseek/);
});
test('selects native URLs, workspace, audio rates, semantic VAD and constrained tools', () => {
  const m = realtimeRoute({ ...blank, ...mini }),
    q = realtimeRoute({ ...blank, ...qwen }),
    o = realtimeRoute({ ...blank, ...ga });
  assert.equal(m.url, 'wss://api.modelbest.cn/v1/realtime?model=MiniCPM-o-5.5&mode=audio');
  assert.equal(realtimeRoute({ ...mini, MINICPM_SITE: 'ai' }).url.includes('.ai/'), true);
  assert.equal(
    q.url,
    'wss://space-6.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime',
  );
  assert.match(realtimeRoute({ ...qwen, QWEN_REGION: 'ap-southeast-1' }).url, /space-6\.ap-southeast-1/);
  assert.throws(() => realtimeRoute({ ...qwen, QWEN_WORKSPACE_ID: 'https://somewhere' }));
  assert.equal(o.rate, 24000);
  assert.equal(q.rate, 16000);
  assert.equal(m.rate, 16000);
  const ms = sessionMessage(m).payload,
    qs = sessionMessage(q).session,
    os = sessionMessage(o).session;
  assert.ok(ms.fc_duplex && ms.generate_audio);
  assert.equal(qs.audio.output.voice, 'Tina');
  assert.equal(qs.audio.input.format.sample_rate, 16000);
  assert.equal(qs.turn_detection.type, 'semantic_vad_ec');
  assert.equal(os.type, 'realtime');
  assert.equal(os.audio.input.turn_detection.interrupt_response, true);
  assert.equal(os.audio.output.format.rate, 24000);
  assert.equal(qs.input_audio_transcription, null);
  assert.deepEqual(Object.keys(qs.tools[0]), ['type', 'function']);
  assert.equal(os.tools[0].function, undefined);
  for (const spec of [ms.system.tools[0].function, qs.tools[0].function, os.tools[0]]) {
    assert.equal(spec.name, 'filter_places');
    assert.deepEqual(spec.parameters.properties.intent.enum, ['all', 'museum', 'unknown']);
    assert.equal(spec.parameters.additionalProperties, false);
  }
});
test('custom speech protocol requires explicit compatible endpoint and model', () => {
  const custom = {
    REALTIME_PROVIDER: 'compatible',
    REALTIME_API_KEY: sample,
    REALTIME_MODEL: 'my-live-entry',
    REALTIME_WS_URL: 'ws://127.0.0.1:9090/v1/realtime',
  };
  for (const p of ['minicpm', 'qwen', 'openai']) {
    const r = realtimeRoute({ ...custom, REALTIME_PROTOCOL: p });
    assert.equal(r.protocol, p);
    assert.match(r.url, /model=my-live-entry/);
  }
  for (const url of [
    'wss://u:p@example.com/a',
    'ws://example.com',
    'https://example.com',
    'wss://example.com?api_key=bad',
    'wss://example.com#frag',
  ])
    assert.throws(() => realtimeRoute({ ...custom, REALTIME_WS_URL: url }));
  assert.throws(() => realtimeRoute({ ...custom, REALTIME_PROTOCOL: 'unknown' }));
});
test('strict input rejects extra fields, bad names, unknown categories and invalid JSON', () => {
  for (const value of ['all', 'museum', 'unknown']) {
    assert.equal(validIntent('filter_places', { intent: value }), value);
    assert.equal(validIntent('filter_places', JSON.stringify({ intent: value })), value);
  }
  for (const body of [
    { intent: 'all', coords: [0, 1] },
    { intent: 'museum', code: 'html' },
    { intent: 'hotel' },
    'bad',
    null,
    [],
    {},
    3,
  ])
    assert.equal(validIntent('filter_places', body), null);
  assert.equal(validIntent('other', { intent: 'all' }), null);
});
test('AudioWorklet resamples 44.1/48 kHz input into 25 × 40 ms mono PCM blocks', () => {
  const file = readFileSync('src/capture.worklet.js', 'utf8');
  for (const sampleRate of [44100, 48000])
    for (const rate of [16000, 24000]) {
      const blocks = [];
      class AudioWorkletProcessor {
        port = { postMessage: (b) => blocks.push(new Int16Array(b)) };
      }
      let A;
      runInNewContext(file, {
        sampleRate,
        AudioWorkletProcessor,
        registerProcessor(name, c) {
          assert.equal(name, 'map-microphone');
          A = c;
        },
      });
      const a = new A({ processorOptions: { rate } });
      for (let i = 0; i < sampleRate; i += 128)
        a.process([[new Float32Array(Math.min(128, sampleRate - i)).fill(-0.25)]]);
      assert.equal(blocks.length, 25);
      for (const b of blocks) {
        assert.equal(b.length, rate / 25);
        assert.ok(b.every((n) => n === -8192));
      }
    }
});
test('MiniCPM FC duplex sends silent units on schedule, correlates tool calls and suppresses old audio', () => {
  const { h, by } = harness(),
    a = createNative(realtimeRoute(mini), h);
  a.open();
  assert.equal(by('session.init').length, 1);
  a.pcm(packet());
  a.receive({ type: 'session.created' });
  assert.equal(by('ready').length, 1);
  for (let i = 0; i < 24; i++) a.pcm(packet());
  assert.equal(by('input.append').length, 0);
  a.pcm(packet(16384));
  for (let i = 0; i < 25; i++) a.pcm(packet());
  const [first, second] = by('input.append').map((e) => e.input);
  assert.equal(first.input_id, 'unit_000001');
  const pcm = Buffer.from(first.audio_base64, 'base64');
  assert.equal(pcm.length, 64000);
  assert.equal(pcm.readFloatLE(63996), 0.5);
  assert.ok(Buffer.from(second.audio_base64, 'base64').every((x) => x === 0));
  a.receive({ type: 'response.unit.started', input_id: first.input_id, unit_index: 0 });
  const call = {
    type: 'response.tool_call.done',
    tool_call_id: 't1',
    call: { name: 'filter_places', arguments: '{"intent":"museum"}' },
  };
  const voice = Buffer.alloc(4);
  voice.writeFloatLE(0.5);
  const out = {
    type: 'response.spoken.delta',
    unit_index: 0,
    audio: voice.toString('base64'),
    sample_rate: 24000,
  };
  a.receive(out);
  assert.equal(by('audio').length, 0);
  a.receive({ ...call, type: 'response.tool_call.begin' });
  a.receive(call);
  a.receive(call);
  assert.equal(by('input.tool_result').length, 1);
  assert.equal(by('result')[0].intent, 'museum');
  a.receive(out);
  assert.equal(by('audio')[0].pcm.readInt16LE(), 16384);
  a.receive({ ...call, tool_call_id: 't2', error: { code: 'parse' } });
  assert.equal(by('input.tool_result').length, 1);
  a.interrupt(true);
  h.onset();
  a.receive(out);
  a.receive({ ...call, tool_call_id: 'late' });
  assert.equal(by('result').length, 1);
  assert.equal(by('audio').length, 1);
  assert.equal(JSON.parse(by('input.tool_result').at(-1).content).ok, false);
});
for (const cfg of [qwen, ga])
  test(cfg.REALTIME_PROVIDER + ' VAD, follow-up audio, cancel, stale and ambiguous tool results', () => {
    const { h, by } = harness(),
      a = createNative(realtimeRoute(cfg), h);
    a.open();
    a.receive({ type: 'session.created' });
    assert.equal(by('ready').length, 0);
    assert.equal(by('session.update').length, 1);
    a.receive({ type: 'session.updated' });
    assert.equal(by('ready').length, 1);
    const event = (type, m = {}) => a.receive({ type, ...m });
    const start = (id) => event('response.created', { response: { id } });
    const turn = (id) => {
      event('input_audio_buffer.speech_started');
      event('input_audio_buffer.speech_stopped');
      start(id);
    };
    const call = (id, cid, intent) =>
      event('response.function_call_arguments.done', {
        response_id: id,
        call_id: cid,
        name: 'filter_places',
        arguments: JSON.stringify({ intent }),
      });
    const done = (id, status = 'completed') => event('response.done', { response: { id, status } });
    const out = (id) =>
      event(cfg === qwen ? 'response.audio.delta' : 'response.output_audio.delta', {
        response_id: id,
        delta: 'AQAAAg==',
      });
    turn('a');
    call('a', 't1', 'museum');
    out('a');
    assert.equal(by('result').length, 0);
    done('a');
    done('a');
    assert.deepEqual(
      by('result').map((m) => m.intent),
      ['museum'],
    );
    assert.equal(by('conversation.item.create')[0].item.call_id, 't1');
    assert.equal(by('response.create').length, 1);
    start('v');
    out('v');
    assert.equal(by('audio').length, 1);
    turn('b');
    out('v');
    done('v');
    call('b', 't2', 'all');
    a.interrupt(true);
    h.onset();
    done('b');
    assert.equal(by('response.cancel').length, 1);
    start('already-cancelled');
    call('already-cancelled', 't3', 'all');
    done('already-cancelled');
    turn('c');
    call('c', 't4', 'all');
    call('c', 't5', 'museum');
    done('c');
    turn('d');
    call('d', 't6', 'unknown');
    done('d');
    turn('e');
    call('e', 't7', 'all');
    done('e', 'cancelled');
    assert.equal(by('result').length, 1);
    assert.equal(by('audio').length, 1);
    turn('f');
    done('f', 'completed');
    turn('g');
    event('response.done', {
      response: {
        id: 'g',
        output: [
          { type: 'function_call', call_id: 't8', name: 'filter_places', arguments: '{"intent":"all"}' },
        ],
      },
    });
    assert.deepEqual(
      by('result').map((m) => m.intent),
      ['museum', 'all'],
    );
    assert.equal(by('response.create').length, 2);
  });

function say(a) {
  for (let i = 0; i < 5; i++) a.pcm(packet(7200));
  for (let i = 0; i < 14; i++) a.pcm(packet());
}
test('Windows assistant never selects the map from the speech grammar, nor falls back on failure', async () => {
  const { h, by } = harness();
  const calls = [];
  const windowsSpeech = {
    recognize: async (data) => {
      assert.equal(Buffer.from(data).toString('ascii', 0, 4), 'RIFF');
      return '显示全部景点';
    },
    speak: async (text) => {
      assert.equal(text, '已更新地图。');
      return Buffer.alloc(9600);
    },
  };
  const config = {
    ...blank,
    ...mini,
    DEEPSEEK_API_KEY: sample,
    MODEL_PROVIDER: 'deepseek',
    SPEECH_ACCELERATION: 'windows',
    windowsSpeech,
  };
  const route = realtimeRoute(config);
  assert.equal(route.silence, 280);
  assert.ok(realtimeStatus(config).windows);
  assert.equal(configStatus(config).stt.label, 'Windows');
  const a = createSegments(route, h, async (url, opts) => {
    calls.push(url);
    assert.equal(JSON.parse(opts.body).messages.at(-1).content, '显示全部景点');
    return answer(calls.length === 1 ? 'museum' : 'unknown');
  });
  say(a);
  await waitFor(() => by('audio').length);
  assert.equal(by('result')[0].intent, 'museum');
  assert.equal(by('audio')[0].rate, 24000);
  say(a);
  await waitFor(() => by('notice').length);
  windowsSpeech.recognize = async () => {
    throw Error('ASR failed');
  };
  say(a);
  await waitFor(() => by('notice').length === 2);
  assert.equal(by('result').length, 1);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((url) => url === 'https://api.deepseek.com/v1/chat/completions'));
  await assert.rejects(createSpeech().recognize(Buffer.alloc(63)), /PCM WAV/);
});
test('Ogg is only accepted when selected for DeepSeek, with the appropriate MIME type and extension', async () => {
  const e = { ...ds, STT_PROVIDER: 'deepseek' };
  const data = Buffer.from('OggS');
  const signal = new AbortController().signal;
  await assert.rejects(
    transcribe(e, data, 'audio/ogg', signal, async () => assert.fail()),
    /PCM WAV/,
  );
  const answer = await transcribe(
    { ...e, DEEPSEEK_ASR_FORMAT: 'ogg' },
    data,
    'audio/ogg',
    signal,
    async (url, opts) => {
      const file = opts.body.get('file');
      assert.equal(file.name, 'recording.ogg');
      assert.equal(file.type, 'audio/ogg');
      return Response.json({ text: '已识别' });
    },
  );
  assert.equal(answer, '已识别');
});
async function waitFor(test) {
  for (let i = 0; i < 100; i++) {
    if (test()) return;
    await delay(10);
  }
  throw Error('timed out waiting for a local transport event');
}
test('DeepSeek ASR uses a single PCM WAV file then strict JSON mode without extra credentials', async () => {
  const { h, by } = harness(),
    calls = [];
  const send = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith('asr')) return Response.json({ text: '显示市中心全部景点' });
    return answer('museum');
  };
  const a = createSegments(realtimeRoute({ ...blank, ...ds }), h, send);
  for (let i = 0; i < 64; i++) a.pcm(packet());
  assert.equal(calls.length, 0);
  say(a);
  await waitFor(() => by('speak').length);
  assert.equal(calls.length, 2);
  const [asr, chat] = calls;
  assert.equal(asr.url, 'https://api.deepseek.com/v1/tools/asr');
  assert.deepEqual(Array.from(asr.opts.body.keys()), ['file']);
  const file = asr.opts.body.get('file');
  assert.equal(file.type, 'audio/wav');
  const wav = Buffer.from(await file.arrayBuffer());
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(chat.url, 'https://api.deepseek.com/v1/chat/completions');
  const payload = JSON.parse(chat.opts.body);
  assert.deepEqual(payload.thinking, { type: 'disabled' });
  assert.equal(payload.model, 'deepseek-flash');
  assert.equal(payload.response_format.type, 'json_object');
  assert.equal(payload.max_tokens, 128);
  assert.ok(payload.messages[0].content.includes('{"intent":"museum"}'));
  assert.equal(payload.messages.at(-1).content, '显示市中心全部景点');
  assert.equal(by('result')[0].intent, 'museum');
  for (const { opts } of calls) {
    assert.equal(opts.headers.Authorization, 'Bearer ' + sample);
    assert.equal(opts.redirect, 'error');
  }
  const env = {
    ...ds,
    STT_PROVIDER: 'deepseek',
    MODEL_PROVIDER: 'deepseek',
    MODELBEST_API_KEY: 'fixture-other-credential',
  };
  const signal = new AbortController().signal;
  await assert.rejects(transcribe(env, wav, 'audio/webm', signal, send), /PCM WAV/);
  await assert.rejects(
    transcribe(env, wav, 'audio/wav', signal, async () => Response.json({ text: env.MODELBEST_API_KEY })),
    /转写内容/,
  );
  await assert.rejects(
    classify(env, 'query', signal, async () => answer('unknown')),
    /识别/,
  );
});
test('pipeline can combine providers. A later utterance aborts and supersedes stalled classification', async () => {
  const { h, by } = harness();
  const r = realtimeRoute({
    ...blank,
    REALTIME_PROVIDER: 'pipeline',
    MODEL_PROVIDER: 'compatible',
    MODEL_FORMAT: 'json_object',
    MODEL_BASE_URL: 'https://example.org/v2',
    MODEL_API_KEY: 'fixture-model',
    MODEL_NAME: 'other',
    STT_API_KEY: 'fixture-asr',
  });
  let release, signal, pack;
  let calls = 0;
  const slow = new Promise((resolve) => {
    release = resolve;
  });
  const send = async (url, opts) => {
    if (url.endsWith('transcriptions')) return Response.json({ text: 'fixture instruction' });
    pack = { url, opts };
    if (++calls === 1) {
      signal = opts.signal;
      await slow;
      return answer('all');
    }
    return answer('museum');
  };
  const a = createSegments(r, h, send);
  say(a);
  await waitFor(() => signal);
  say(a);
  await waitFor(() => by('result').length);
  assert.ok(signal.aborted);
  release();
  await delay(30);
  assert.equal(pack.url, 'https://example.org/v2/chat/completions');
  assert.equal(pack.opts.headers.Authorization, 'Bearer fixture-model');
  assert.equal(JSON.parse(pack.opts.body).response_format.type, 'json_object');
  assert.deepEqual(
    by('result').map((x) => x.intent),
    ['museum'],
  );
  assert.equal(by('speak').length, 1);
  assert.equal(by('onset').length, 2);
});
test('explicit DeepSeek synthesis joins split PCM samples, streams and cancels on interruption', async () => {
  const { h, by } = harness();
  let controller, synthesis;
  const send = async (url, opts) => {
    if (url.endsWith('asr')) return Response.json({ text: 'fixture' });
    if (url.endsWith('completions')) return answer('all');
    synthesis = { url, opts };
    return new Response(
      new ReadableStream({
        start(c) {
          controller = c;
          c.enqueue(new Uint8Array([1, 2, 3]));
          c.enqueue(new Uint8Array([4]));
        },
      }),
      { headers: { 'Content-Type': 'audio/pcm' } },
    );
  };
  const a = createSegments(
    realtimeRoute({ ...ds, SEGMENT_TTS: 'deepseek', DEEPSEEK_VOICE: 'tide' }),
    h,
    send,
  );
  say(a);
  await waitFor(() => by('audio').length === 2);
  assert.equal(synthesis.url, 'https://api.deepseek.com/v1/tools/tts');
  assert.deepEqual(JSON.parse(synthesis.opts.body), {
    text: '已更新地图。',
    voice_id: 'tide',
    format: 'pcm',
  });
  assert.equal(by('speak').length, 0);
  assert.deepEqual(Buffer.concat(by('audio').map((x) => x.pcm)), Buffer.from([1, 2, 3, 4]));
  assert.ok(by('audio').every((x) => x.rate === 24000));
  a.pcm(packet(5000));
  a.pcm(packet(5000));
  assert.ok(synthesis.opts.signal.aborted);
  controller.enqueue(new Uint8Array([5, 6]));
  controller.close();
  await delay(20);
  assert.equal(by('audio').length, 2);
});
test('loopback WebSocket requires same origin and subprotocol, rejects concurrent calls and bad packets', async () => {
  let sends = 0;
  const srv = createApp(
    ds,
    () => {
      sends++;
    },
    () => {
      sends++;
    },
  );
  const origin = (await listen(srv)).slice(0, -1);
  const url = origin.replace('http:', 'ws:') + '/api/realtime';
  const open = (origin, protocol = 'a2ui-map.v1') => new WebSocket(url, protocol, { origin });
  try {
    for (const sock of [open('https://example.org'), open(origin, 'bad')]) {
      const [err] = await once(sock, 'error');
      assert.match(err.message, /403/);
    }
    const sock = open(origin);
    const receive = async (ws) => JSON.parse((await once(ws, 'message'))[0].toString());
    const info = await receive(sock);
    assert.equal(info.type, 'ready');
    assert.equal(info.localVoice, true);
    const tab = open(origin);
    assert.match((await receive(tab)).message, /已有通话/);
    const interrupted = receive(sock);
    sock.send('{"type":"interrupt"}');
    assert.equal((await interrupted).type, 'interrupted');
    const invalid = receive(sock);
    sock.send(Buffer.alloc(60));
    assert.match((await invalid).message, /格式/);
    await once(sock, 'close');
    assert.equal(sends, 0);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});
test('empty keys and provider error details never reach a remote transport or the browser respectively', async () => {
  for (const configured of [false, true]) {
    let connects = 0;
    const server = createApp(configured ? mini : blank, fetch, () => {
      connects++;
      throw Error(sample);
    });
    const origin = (await listen(server)).slice(0, -1);
    try {
      const socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/realtime', 'a2ui-map.v1', {
        origin,
      });
      const msg = JSON.parse((await once(socket, 'message'))[0].toString());
      assert.equal(msg.type, 'error');
      assert.ok(!msg.message.includes(sample));
      assert.equal(connects, configured ? 1 : 0);
      await once(socket, 'close');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }
});
test(
  'custom loopback endpoint exercises the shipped WebSocket transport without injected connectors',
  { timeout: 6000 },
  async () => {
    const upstream = new WebSocket.Server({ host: '127.0.0.1', port: 0 });
    await once(upstream, 'listening');
    const config = {
      REALTIME_PROVIDER: 'compatible',
      REALTIME_PROTOCOL: 'qwen',
      REALTIME_VOICE: 'custom-voice',
      REALTIME_MODEL: 'local-test',
      REALTIME_API_KEY: sample,
      REALTIME_WS_URL: 'ws://127.0.0.1:' + upstream.address().port + '/my-live-model',
    };
    const srv = createApp(config);
    const origin = (await listen(srv)).slice(0, -1);
    const arrived = once(upstream, 'connection');
    const browser = new WebSocket(origin.replace('http:', 'ws:') + '/api/realtime', 'a2ui-map.v1', {
      origin,
    });
    const incoming = [];
    browser.on('message', (data) => incoming.push(JSON.parse(data.toString())));
    let remote;
    try {
      const [ws, req] = await arrived;
      remote = ws;
      assert.equal(req.url, '/my-live-model?model=local-test');
      assert.equal(req.headers.authorization, 'Bearer ' + sample);
      const send = (type, data = {}) => remote.send(JSON.stringify({ type, ...data }));
      send('session.created');
      const setup = JSON.parse((await once(remote, 'message'))[0].toString()).session;
      assert.equal(setup.audio.output.voice, 'custom-voice');
      assert.equal(setup.tools[0].function.name, 'filter_places');
      send('session.updated');
      await waitFor(() => incoming.length);
      assert.equal(incoming[0].rate, 16000);
      const audio = packet(2533);
      browser.send(audio);
      const msg = JSON.parse((await once(remote, 'message'))[0].toString());
      assert.deepEqual(Buffer.from(msg.audio, 'base64'), audio);
      send('input_audio_buffer.speech_started');
      send('input_audio_buffer.speech_stopped');
      send('response.created', { response: { id: 'speech1' } });
      send('response.function_call_arguments.done', {
        response_id: 'speech1',
        call_id: 'c1',
        name: 'filter_places',
        arguments: '{"intent":"museum"}',
      });
      send('response.done', { response: { id: 'speech1', status: 'completed' } });
      await waitFor(() => incoming.some((m) => m.type === 'result'));
      assert.deepEqual(
        incoming
          .find((m) => m.type === 'result')
          .messages[0].updateDataModel.value.places.map((p) => p.id),
        ['p01', 'p04', 'p08'],
      );
      send('error', { error: { message: sample } });
      await once(browser, 'close');
      assert.equal(incoming.at(-1).type, 'error');
      assert.ok(!JSON.stringify(incoming).includes(sample));
    } finally {
      browser.terminate();
      remote?.terminate();
      upstream.close();
      srv.closeAllConnections();
      srv.close();
    }
  },
);
