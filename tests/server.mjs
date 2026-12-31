import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { createApp } from '../server.mjs';
import { classify, transcribe, configStatus } from '../providers.mjs';
import { listen, expected, data } from './helpers.mjs';

const sample = parseEnv(readFileSync('.env.example', 'utf8'));
const env = { ...sample, MODEL_API_KEY: 'unit-only-model', STT_API_KEY: 'unit-only-audio' };
const signal = new AbortController().signal;
const completion = (result, finish_reason = 'stop') =>
  Response.json({ choices: [{ finish_reason, message: { content: JSON.stringify(result) } }] });
const headers = { 'Content-Type': 'application/json', 'X-A2UI-Map': '1' };
const post = (text, opts = {}) => ({ method: 'POST', headers, body: JSON.stringify({ text }), ...opts });
async function fixture(t, config, send) {
  const server = createApp(config, send);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return listen(server);
}
test('one synthetic GeoJSON, bounded coordinates, distinct points and areas', () => {
  assert.equal(data.type, 'FeatureCollection');
  assert.equal(data.features.filter((f) => f.properties.kind === 'place').length, expected.all.length);
  assert.ok(data.features.some((f) => f.properties.kind === 'walk' && f.geometry.type === 'LineString'));
  assert.ok(data.features.some((f) => f.properties.kind === 'block' && f.geometry.type === 'Polygon'));
  const [w, s, e, n] = data.bbox;
  for (const f of data.features) {
    const flat = f.geometry.coordinates.flat(Infinity);
    for (let i = 0; i < flat.length; i += 2)
      assert.ok(flat[i] >= w && flat[i] <= e && flat[i + 1] >= s && flat[i + 1] <= n);
    if (f.geometry.type === 'Polygon') {
      const ring = f.geometry.coordinates[0];
      assert.deepEqual(ring[0], ring.at(-1));
      assert.ok(ring.slice(1).reduce((sum, [x, y], i) => sum + x * ring[i][1] - y * ring[i][0], 0) < 0);
    }
  }
});
test('a running app rereads settings, normalizes provider case and rejects stale recording revisions', async (t) => {
  let config = { ...sample };
  let calls = 0;
  const url = await fixture(
    t,
    () => config,
    async (dest, options) => {
      calls++;
      assert.equal(dest, 'https://api.deepseek.com/v1/chat/completions');
      assert.equal(options.headers.Authorization, 'Bearer fixture-reload-key');
      return completion({ intent: 'museum' });
    },
  );
  const status = async () => await (await fetch(url + 'api/status')).json();
  const initial = await status();
  assert.equal(initial.model.ready, false);
  assert.equal(initial.stt.ready, false);
  assert.equal((await fetch(url + 'api/text', post('输入'))).status, 503);
  config = {
    ...sample,
    MODEL_PROVIDER: 'DeepSeek',
    STT_PROVIDER: 'DEEPSEEK',
    DEEPSEEK_API_KEY: 'fixture-reload-key',
  };
  const current = await status();
  assert.notEqual(current.revision, initial.revision);
  assert.equal(current.model.label, 'DeepSeek');
  assert.equal(current.stt.label, 'DeepSeek');
  assert.ok(current.stt.wav);
  assert.equal((await status()).revision, current.revision);
  assert.ok(!JSON.stringify(current).includes(config.DEEPSEEK_API_KEY));
  const ok = await (await fetch(url + 'api/text', post('测试'))).json();
  assert.equal(ok.intent, 'museum');
  assert.equal(calls, 1);
  config = { ...config, DEEPSEEK_API_KEY: 'fixture-replaced' };
  const stale = { 'X-A2UI-Config': current.revision, 'X-A2UI-Map': '1' };
  const upload = await fetch(url + 'api/transcribe', {
    method: 'POST',
    headers: { ...stale, 'Content-Type': 'audio/wav' },
    body: 'RIFF',
  });
  assert.equal(upload.status, 409);
  assert.equal(
    (await fetch(url + 'api/text', post('旧录音', { headers: { ...headers, ...stale } }))).status,
    409,
  );
  config = { ...sample };
  assert.equal((await fetch(url + 'api/text', post('已清空'))).status, 503);
  assert.equal(calls, 1);
});
test('empty keys do not cause an external request, providers are independent', async (t) => {
  assert.equal(sample.MODEL_API_KEY, '');
  assert.equal(sample.STT_API_KEY, '');
  let count = 0;
  const url = await fixture(t, sample, () => {
    count++;
    throw Error();
  });
  assert.equal((await fetch(url + 'api/text', post('只看博物馆'))).status, 503);
  assert.equal(
    (
      await fetch(url + 'api/transcribe', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'audio/webm' },
        body: 'x',
      })
    ).status,
    503,
  );
  assert.equal(count, 0);
  assert.equal(configStatus({ ...sample, STT_API_KEY: 'test' }).model.ready, false);
  assert.equal(configStatus({ ...sample, MODEL_API_KEY: 'test' }).stt.ready, false);
  assert.equal(configStatus({ ...sample, STT_API_KEY: 'test' }).stt.ready, true);
});
test('only explicit localhost endpoints, protected configuration, safe failures', async (t) => {
  const url = await fixture(t, env, async () => new Response(env.MODEL_API_KEY, { status: 401 }));
  for (const path of ['.env', '.env.example', 'server.mjs', '../.env', 'api', 'data/downtown.geojson'])
    assert.equal((await fetch(url + path)).status, 404);
  const page = await fetch(url),
    html = await page.text();
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  const status = await (await fetch(url + 'api/status')).text();
  const bad = await fetch(url + 'api/text', post('hello'));
  assert.equal(bad.status, 502);
  const message = await bad.text();
  assert.match(message, /401/);
  for (const key of [env.MODEL_API_KEY, env.STT_API_KEY])
    assert.ok(![html, status, message].some((v) => v.includes(key)));
  assert.equal(
    (
      await fetch(
        url + 'api/text',
        post('a', { headers: { ...headers, origin: 'https://outside.invalid' } }),
      )
    ).status,
    403,
  );
  assert.equal((await fetch(url + 'api/text', post('a', { headers: {} }))).status, 403);
  assert.equal((await fetch(url + 'api/text', post('a', { body: '{' }))).status, 400);
  assert.equal((await fetch(url + 'api/text', post(' '))).status, 400);
  assert.equal((await fetch(url + 'api/text', post('a'.repeat(301)))).status, 400);
  assert.equal((await fetch(url + 'api/text', post('z'.repeat(4100)))).status, 413);
  assert.equal((await fetch(url + 'api/transcribe', post('a'))).status, 415);
});
test('model output alone controls the backend data update, no input keyword branch', async (t) => {
  const replies = ['museum', 'all'];
  const url = await fixture(t, env, async (target, opts) => {
    assert.equal(target, 'https://api.openai.com/v1/chat/completions');
    assert.equal(opts.headers.Authorization, 'Bearer ' + env.MODEL_API_KEY);
    assert.equal(opts.redirect, 'error');
    const body = JSON.parse(opts.body);
    assert.equal(body.messages[1].content, '同一段任意输入');
    assert.equal(body.response_format.json_schema.strict, true);
    assert.deepEqual(body.response_format.json_schema.schema.properties.intent.enum, [
      'all',
      'museum',
      'unknown',
    ]);
    return completion({ intent: replies.shift() });
  });
  for (const intent of ['museum', 'all']) {
    const result = await (await fetch(url + 'api/text', post('同一段任意输入'))).json();
    assert.equal(result.intent, intent);
    assert.equal(result.messages.length, 1);
    const msg = result.messages[0];
    assert.equal(msg.version, '1.0');
    assert.equal(msg.updateDataModel.surfaceId, 'downtown-walk');
    assert.deepEqual(
      msg.updateDataModel.value.places,
      expected[intent].map(({ sx, sy, ...p }) => p),
    );
  }
});
test('unknown, invalid, extra data, refusal and truncation are rejected', async () => {
  for (const invalid of [
    { intent: 'unknown' },
    { intent: 'park' },
    { intent: 'museum', places: [] },
    null,
    'all',
    [],
  ]) {
    await assert.rejects(
      classify(env, '只看博物馆', signal, async () => completion(invalid)),
      (e) => e.status === 422,
    );
  }
  for (const make of [
    () => completion({ intent: 'all' }, 'length'),
    () => Response.json({ choices: [{ finish_reason: 'stop', message: { refusal: 'x' } }] }),
  ])
    await assert.rejects(
      classify(env, 'x', signal, async () => make()),
      (e) => e.status === 422,
    );
  await assert.rejects(
    classify(env, 'x', signal, async () => {
      throw Error(env.MODEL_API_KEY);
    }),
    (e) => !e.message.includes(env.MODEL_API_KEY),
  );
});
test('multipart audio uses only the STT credential and Chinese language hint', async () => {
  const text = await transcribe(env, Buffer.from('bytes'), 'audio/webm', signal, async (url, opts) => {
    assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(opts.headers.Authorization, 'Bearer ' + env.STT_API_KEY);
    assert.equal(opts.body.get('languages[]'), 'zh');
    assert.equal(opts.body.has('language'), false);
    assert.equal(opts.body.get('file').name, 'recording.webm');
    assert.equal(await opts.body.get('file').text(), 'bytes');
    return Response.json({ text: '  语音转写测试  ' });
  });
  assert.equal(text, '语音转写测试');
  for (const text of ['  ', env.STT_API_KEY, env.MODEL_API_KEY])
    await assert.rejects(
      transcribe(env, Buffer.from('x'), 'audio/webm', signal, async () => Response.json({ text })),
    );
});
test('explicit Gemini and compatible routes, invalid configuration never falls back', async () => {
  for (const [provider, base] of [
    ['gemini', 'https://generativelanguage.googleapis.com/v1beta/openai'],
    ['compatible', 'https://example.invalid/v1'],
  ]) {
    await classify(
      { ...env, MODEL_PROVIDER: provider, MODEL_BASE_URL: 'https://example.invalid/v1/' },
      'x',
      signal,
      async (url) => {
        assert.equal(url, base + '/chat/completions');
        return completion({ intent: 'all' });
      },
    );
  }
  for (const base of [
    'http://example.invalid',
    'https://user:pw@example.invalid/path',
    'invalid',
    'https://example.invalid/?token=1',
  ])
    assert.equal(
      configStatus({ ...env, MODEL_PROVIDER: 'compatible', MODEL_BASE_URL: base }).model.ready,
      false,
    );
  assert.equal(configStatus({ ...env, MODEL_PROVIDER: 'other' }).model.ready, false);
});
