import WebSocket from '../vendor/ws.cjs';
import { update } from '../src/protocol.mjs';
import { realtimeRoute } from './config.mjs';
import { createNative } from './native.mjs';
import { createSegments, activity } from './segments.mjs';

function connectProvider(url, options) {
  return new WebSocket(url, options);
}
const wsOpen = (s) => s?.readyState === WebSocket.OPEN;

// Keep both the endpoint and the Authorization header on the server. Only
// normalized protocol events and locally computed data reach the page.
function bridge(client, route, geo, send, connect) {
  let remote,
    adapter,
    gate,
    pendingTurn,
    ready = false,
    closed = false,
    epoch = 0;
  const initTimer = setTimeout(() => failure('实时服务连接超时，请检查网络和配置。'), 18000);
  const sessionTimer = setTimeout(
    () => failure('已达到 .env 中设置的通话时长，连接已结束。'),
    route.maxSeconds * 1000,
  );
  let lastFrame = Date.now();
  const watchdog = setInterval(() => {
    if (ready && Date.now() - lastFrame > 10000) failure('音频输入中断，已结束通话。');
  }, 2000);
  function push(type, data = {}) {
    if (closed || !wsOpen(client)) return;
    if (client.bufferedAmount > 1500000) return finish();
    client.send(JSON.stringify({ type, epoch, ...data }));
  }
  function finish() {
    if (closed) return;
    closed = true;
    epoch++;
    clearTimeout(initTimer);
    clearTimeout(sessionTimer);
    clearInterval(watchdog);
    clearTimeout(pendingTurn);
    if (route.protocol === 'pipeline') adapter?.interrupt();
    if (wsOpen(remote) && route.protocol === 'minicpm')
      remote.send(JSON.stringify({ type: 'session.close' }));
    for (const socket of [remote, client]) {
      if (!socket) continue;
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else if (wsOpen(socket)) socket.close(1000);
      if (socket.readyState !== WebSocket.CLOSED) setTimeout(() => socket.terminate(), 1200).unref();
    }
  }
  function failure(message) {
    push('error', { message });
    finish();
  }
  const h = {
    epoch: () => epoch,
    ready() {
      clearTimeout(initTimer);
      ready = true;
      lastFrame = Date.now();
      push('ready', { rate: route.rate, localVoice: route.tts === 'local' });
    },
    onset() {
      clearTimeout(pendingTurn);
      epoch++;
      push('onset');
    },
    settle() {
      push('settle');
      clearTimeout(pendingTurn);
      if (route.protocol !== 'pipeline')
        pendingTurn = setTimeout(() => {
          epoch++;
          adapter.interrupt(true);
          push('interrupted');
          h.note('等待地图指令超时，请重新说一次。');
        }, 25000);
    },
    note(message) {
      clearTimeout(pendingTurn);
      push('notice', { message });
    },
    failure,
    commit(intent, details = {}) {
      clearTimeout(pendingTurn);
      const message = update(geo, intent);
      const { count } = message.updateDataModel.value;
      const reply =
        intent === 'museum' ? '已显示' + count + '处博物馆。' : '已显示全部' + count + '处景点。';
      push('result', { intent, messages: [message], details });
      return reply;
    },
    audio(pcm, rate) {
      push('audio', { rate, pcm: pcm.toString('base64') });
    },
    speak(text) {
      push('speak', { text });
    },
    send(msg) {
      if (!wsOpen(remote) || closed) return;
      if (remote.bufferedAmount > 800000) return failure('实时上传积压，已断开以避免延迟。');
      remote.send(JSON.stringify(msg));
    },
  };
  client.on('error', finish);
  client.on('close', finish);
  client.on('message', (data, binary) => {
    if (closed) return;
    try {
      if (binary) {
        if (!ready || data.length !== (route.rate * 2) / 25) return failure('实时音频格式不正确。');
        lastFrame = Date.now();
        gate?.pcm(data);
        adapter.pcm(data);
        return;
      }
      const msg = JSON.parse(data.toString());
      if (msg.type === 'end') return finish();
      if (msg.type !== 'interrupt' || !ready) return failure('无效的实时控制消息。');
      clearTimeout(pendingTurn);
      epoch++;
      gate?.reset();
      adapter.interrupt(true);
      push('interrupted');
    } catch {
      failure('本机实时语音处理失败。');
    }
  });
  if (route.protocol === 'pipeline') {
    adapter = createSegments(route, h, send);
    h.ready();
    return;
  }
  adapter = createNative(route, h);
  if (route.protocol === 'minicpm')
    gate = activity(
      route,
      () => {
        adapter.interrupt();
        h.onset();
      },
      h.settle,
    );
  try {
    const headers = { Authorization: 'Bearer ' + route.key };
    if (route.protocol === 'qwen') headers['X-DashScope-OmniRealtime'] = 'true';
    remote = connect(route.url, {
      headers,
      handshakeTimeout: 15000,
      followRedirects: false,
      perMessageDeflate:
        route.provider === 'minicpm'
          ? { clientNoContextTakeover: true, zlibDeflateOptions: { level: 1 } }
          : false,
      maxPayload: 4 * 1024 * 1024,
    });
    remote.on('error', () => failure('实时服务连接失败，请检查网络、密钥或模型权限。'));
    remote.on('unexpected-response', (_req, res) => {
      const status = Number(res.statusCode);
      res.resume();
      failure('实时服务握手失败（' + status + '），请检查密钥、地域和模型权限。');
    });
    remote.on('close', () => failure('实时服务已断开，已停止录音。'));
    remote.on('open', () => {
      if (!closed) adapter.open();
    });
    remote.on('message', (data, binary) => {
      if (closed) return;
      try {
        if (binary) throw Error();
        adapter.receive(JSON.parse(data.toString()));
      } catch {
        failure('实时服务事件格式异常，已断开。');
      }
    });
  } catch {
    failure('无法建立实时连接，请检查 .env。');
  }
}

export function attachRealtime(server, env, geo, send, connect = connectProvider) {
  const wss = new WebSocket.Server({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  let active;
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const port = req.socket.localPort,
      host = req.headers.host;
    if (
      req.method !== 'GET' ||
      !['/api/realtime', '/api/realtime/windows'].includes(req.url) ||
      !['localhost:' + port, '127.0.0.1:' + port].includes(host) ||
      req.headers.origin !== 'http://' + host ||
      req.headers['sec-websocket-protocol'] !== 'a2ui-map.v1'
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      client.on('error', () => {});
      function reject(message) {
        client.send(JSON.stringify({ type: 'error', message }));
        client.close(1008);
      }
      if (active && active.readyState < 2) return reject('已有通话，请先结束另一窗口的会话。');
      let route;
      try {
        const selected = req.url.endsWith('/windows') ? 'windows' : 'cloud';
        const config = typeof env === 'function' ? env(selected) : env;
        route = realtimeRoute(config);
        if ((route.provider === 'windows') !== (selected === 'windows'))
          return reject('语音配置已更改，请刷新页面。');
      } catch {
        return reject('实时语音配置未完成，请检查 .env。');
      }
      active = client;
      client.on('close', () => {
        if (active === client) active = null;
      });
      bridge(client, route, geo, send, connect);
    });
  });
  server.once('close', () => wss.close());
}
