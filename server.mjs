import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { configStatus, readConfig, classify, transcribe, SafeError } from './providers.mjs';
import { update } from './src/protocol.mjs';
import { attachRealtime } from './realtime/bridge.mjs';
import { realtimeStatus } from './realtime/config.mjs';
import { createTransport } from './transport.mjs';
import { createSpeech } from './windows-speech.mjs';
import WebSocket from './vendor/ws.cjs';

const read = (name) => readFileSync(new URL(name, import.meta.url));
const geo = JSON.parse(read('./data/downtown.geojson'));
const publicConfig = (env) => ({ ...configStatus(env), realtime: realtimeStatus(env) });
const elapsed = (start) => Math.round((performance.now() - start) * 10) / 10;
async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw new SafeError('输入过长或录音过大。', 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new SafeError('输入过长或录音过大。', 413);
    chunks.push(chunk);
  }
  if (!size) throw new SafeError('输入或录音内容为空。');
  return Buffer.concat(chunks);
}

// A fixed, same-origin API. No file server, fallback provider, access log or
// provider response passthrough. The optional transport is for isolated tests.
export function createApp(settings = readConfig, send = fetch, connect) {
  const speech = createSpeech();
  const transport = settings === readConfig && send === fetch ? createTransport() : null;
  if (transport) {
    send = transport.send;
    const open = connect ?? ((url, opts) => new WebSocket(url, opts));
    connect = (url, opts) => open(url, { ...opts, agent: transport.wsAgent(url) });
  }
  // Read the current file at the boundary of a new request. One in-flight
  // request or conversation keeps its original immutable settings. Only a
  // random change marker is public, never a key or a hash derived from one.
  let previous, revision;
  function current(requested) {
    const raw = typeof settings === 'function' ? settings() : settings;
    const snapshot = JSON.stringify(raw);
    if (previous !== snapshot) {
      previous = snapshot;
      revision = randomUUID();
    }
    const preferred = raw.SPEECH_ACCELERATION || 'cloud';
    const mode = requested || preferred;
    if (
      !['cloud', 'windows'].includes(preferred) ||
      !['cloud', 'windows'].includes(mode) ||
      (mode === 'windows' && preferred !== 'windows')
    )
      throw new SafeError('请检查 SPEECH_ACCELERATION 并刷新页面。', 409);
    const config = { ...raw, SPEECH_ACCELERATION: mode };
    if (mode === 'windows') {
      config.windowsSpeech = speech;
      config.prepareText = () => transport?.prepare(config, 'text');
    }
    return { config, revision, switchable: preferred === 'windows' };
  }
  const page = read('./web.html');
  const worklet = read('./src/capture.worklet.js');
  const server = createServer(async (req, res) => {
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'microphone=(self), geolocation=(), camera=()',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self' 'unsafe-inline'; worker-src 'self'; style-src 'unsafe-inline'; img-src data:; media-src blob:; connect-src 'self' ws://127.0.0.1:" +
        req.socket.localPort +
        ' ws://localhost:' +
        req.socket.localPort +
        "; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    };
    const reply = (obj, status = 200) => {
      if (!res.destroyed)
        res
          .writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify(obj));
    };
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      const port = req.socket.localPort;
      const host = req.headers.host;
      if (
        !['127.0.0.1:' + port, 'localhost:' + port].includes(host) ||
        (req.headers.origin && req.headers.origin !== 'http://' + host)
      )
        throw new SafeError('仅允许本机同源请求。', 403);
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' }).end(page);
        return;
      }
      if (req.method === 'GET' && req.url === '/capture.worklet.js') {
        res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' }).end(worklet);
        return;
      }
      if (req.method === 'GET' && req.url === '/api/status') {
        const { config, revision, switchable } = current(req.headers['x-a2ui-speech']);
        const kind = req.headers['x-a2ui-prepare'];
        if (['text', 'voice', 'page', 'realtime'].includes(kind)) transport?.prepare(config, kind);
        return reply({
          ...publicConfig(config),
          revision,
          ...(switchable ? { speech: config.SPEECH_ACCELERATION } : {}),
          app: 'downtown-a2ui-map',
          version: '1.2.0',
        });
      }
      if (req.method !== 'POST' || !['/api/text', '/api/transcribe'].includes(req.url))
        throw new SafeError('不存在的接口。', 404);
      if (req.headers['x-a2ui-map'] !== '1') throw new SafeError('请求来源无效。', 403);
      const { config, revision } = current(req.headers['x-a2ui-speech']);
      if (req.headers['x-a2ui-config'] !== undefined && req.headers['x-a2ui-config'] !== revision)
        throw new SafeError('录音期间配置已更改，本次请求已停止。请重新录音或提交文本。', 409);
      const type = (req.headers['content-type'] ?? '').split(';')[0].trim();
      if (req.url === '/api/text') {
        if (type !== 'application/json') throw new SafeError('需要 JSON 文本。', 415);
        const raw = await readBody(req, 4096);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          throw new SafeError('请求格式有误。');
        }
        const text = typeof body?.text === 'string' ? body.text.trim() : '';
        if (!text || text.length > 300 || Object.keys(body).length !== 1)
          throw new SafeError('请输入 1 至 300 个字符。');
        const t = performance.now();
        const intent = await classify(config, text, controller.signal, send);
        const model = elapsed(t);
        return reply({ intent, model, messages: [update(geo, intent)] });
      }
      if (!['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav'].includes(type))
        throw new SafeError('不支持的录音格式。', 415);
      const bytes = await readBody(req, 24 * 1024 * 1024);
      const t = performance.now();
      const text = await transcribe(config, bytes, type, controller.signal, send);
      reply({ text, stt: elapsed(t) });
    } catch (e) {
      if (e instanceof SafeError) reply({ error: e.message }, e.status);
      else reply({ error: '本地服务处理失败，请重试。' }, 500);
    }
  });
  if (transport)
    server.once('listening', () => {
      try {
        if (current().config.SPEECH_ACCELERATION === 'windows') speech.start();
      } catch {}
    });
  server.once('close', () => {
    transport?.close();
    speech.close();
  });
  attachRealtime(server, (mode) => current(mode).config, geo, send, connect);
  return server;
}

// A second double click can reuse the server in this exact directory. Keep
// CLI control off HTTP, so a web page cannot shut the local service down.
const pipe =
  '\\\\.\\pipe\\a2ui-map-' +
  createHash('sha256')
    .update(import.meta.url.toLowerCase())
    .digest('hex')
    .slice(0, 32);
function contactInstance(command) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false);
    const client = net.connect(pipe);
    client.setTimeout(1500, () => client.destroy());
    client.on('error', () => resolve(false));
    client.once('connect', () => client.write(command));
    client.on('data', (buf) => {
      resolve(buf.toString() === 'ok');
      client.end();
    });
    client.on('close', () => resolve(false));
  });
}
function monitorInstance() {
  if (process.platform !== 'win32') return;
  const control = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.setTimeout(1500, () => socket.destroy());
    socket.once('data', (buf) => {
      if (buf.toString() === 'stop') socket.end('ok', () => process.exit(0));
      else socket.end(buf.toString() === 'ping' ? 'ok' : 'invalid');
    });
  });
  control.on('error', () => console.warn('重复启动检测不可用。'));
  control.listen(pipe);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.includes('--stop')) {
      console.log(
        (await contactInstance('stop'))
          ? '本目录的地图服务已停止。'
          : '本目录没有正在运行的新版地图服务。',
      );
      process.exit(0);
    }
    if (process.argv.includes('--check')) {
      const { realtime, model, stt } = publicConfig(readConfig());
      console.log('仅检查本机 .env 的必填项和格式，未联网，也未验证账号权限。');
      for (const [name, entry] of [
        [realtime.label + ' ' + realtime.mode, realtime],
        ['手动文本', model],
        ['手动录音转写', stt],
      ])
        console.log(
          name +
            '　' +
            (entry.ready ? (entry === realtime ? '' : entry.label + ' ') + '配置完整' : entry.reason),
        );
      process.exit(0);
    }
    const server = createApp();
    const url = 'http://127.0.0.1:4319/';
    function openBrowser() {
      if (process.argv.includes('--open') && process.platform === 'win32') {
        const child = spawn('cmd.exe', ['/d', '/c', 'start', '', url], {
          windowsHide: true,
          stdio: 'ignore',
        });
        child.on('error', () => console.log('请在浏览器中打开上方地址。'));
        child.unref();
      }
    }
    server.on('error', async (e) => {
      if (e.code === 'EADDRINUSE' && (await contactInstance('ping'))) {
        console.log('本目录的地图服务已运行。' + url);
        openBrowser();
        return;
      }
      console.error(
        e.code === 'EADDRINUSE' ? '4319 端口已被占用，请先关闭已有服务。' : '本地服务未能启动。',
      );
      process.exitCode = 1;
    });
    server.listen(4319, '127.0.0.1', () => {
      monitorInstance();
      console.log('A2UI 地图  ' + url + '   使用 Ctrl+C 停止服务。');
      openBrowser();
    });
  } catch (e) {
    console.error(e instanceof SafeError ? e.message : '启动失败，请检查预构建页面与地图数据。');
    process.exitCode = 1;
  }
}
