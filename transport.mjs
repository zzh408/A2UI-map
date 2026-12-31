// One small connection pool per local server. Only the configured first-party
// endpoints participate. Warming a socket does not send HTTP, auth or audio.
import https from 'node:https';
import tls from 'node:tls';

const deepHost = 'api.deepseek.com';
const miniHosts = new Set(['api.modelbest.cn', 'api.modelbest.ai']);
const usable = (s) => s && !s.destroyed && !s.readableEnded && s.writable;

export class PreparedAgent extends https.Agent {
  constructor(host) {
    super({ keepAlive: true, maxFreeSockets: 1, maxSockets: 4, scheduling: 'lifo' });
    this.hostName = host;
    this.pending = null;
  }
  prepare() {
    if (usable(this.pending) || Object.values(this.freeSockets).some((list) => list.some(usable))) return;
    const socket = tls.connect({
      port: 443,
      host: this.hostName,
      servername: this.hostName,
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: true,
    });
    socket.setNoDelay(true);
    socket.unref();
    this.pending = socket;
    // Do not poll or restart idle sockets in the background.
    const expire = () => {
      if (this.pending === socket) {
        this.pending = null;
        socket.destroy();
      }
    };
    socket.once('error', expire);
    socket.once('end', expire);
    socket.once('close', expire);
    const ttl = setTimeout(expire, 9000);
    ttl.unref();
  }
  createConnection(opts, callback) {
    const socket = this.pending;
    if (opts.host === this.hostName && Number(opts.port) === 443 && usable(socket)) {
      this.pending = null;
      socket.ref();
      return socket;
    }
    return super.createConnection(opts, callback);
  }
  destroy() {
    this.pending?.destroy();
    this.pending = null;
    super.destroy();
  }
}

async function post(url, opts, agent) {
  // Serialize FormData once. A single write avoids splitting the multipart
  // boundary, file and footer into separate TLS writes.
  const payload = new Response(opts.body);
  const bytes = Buffer.from(await payload.arrayBuffer());
  const headers = { ...opts.headers, 'Content-Length': bytes.length };
  if (!headers['Content-Type']) headers['Content-Type'] = payload.headers.get('content-type');
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', headers, agent, signal: opts.signal }, (res) => {
      const chunks = [];
      let length = 0;
      res.on('data', (chunk) => {
        length += chunk.length;
        if (length > 1024 * 1024) {
          res.destroy(new Error('Response too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        if (!res.complete) return reject(new Error('Incomplete response'));
        const status = res.statusCode;
        resolve(
          new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks, length), {
            status,
          }),
        );
      });
    });
    req.on('error', reject);
    req.setNoDelay(true);
    req.end(bytes);
  });
}
export function createTransport() {
  const agents = new Map();
  const pool = (host) => {
    if (!agents.has(host)) agents.set(host, new PreparedAgent(host));
    return agents.get(host);
  };
  return {
    prepare(env, kind) {
      const mode = env.NETWORK_WARMUP || 'interaction';
      if (!['interaction', 'page'].includes(mode) || (kind === 'page' && mode !== 'page')) return;
      const either = kind === 'page';
      const text = env.MODEL_PROVIDER?.trim().toLowerCase() === 'deepseek';
      const windows = env.SPEECH_ACCELERATION === 'windows';
      const voice = !windows && env.STT_PROVIDER?.trim().toLowerCase() === 'deepseek';
      if (
        env.DEEPSEEK_API_KEY?.trim() &&
        (((either || kind === 'voice') && (text || voice)) ||
          ((kind === 'text' || (windows && kind === 'realtime')) && text))
      )
        pool(deepHost).prepare();
      if (
        !windows &&
        (either || kind === 'realtime') &&
        (env.REALTIME_PROVIDER || 'minicpm') === 'minicpm' &&
        env.MODELBEST_API_KEY?.trim()
      ) {
        const host = 'api.modelbest.' + (env.MINICPM_SITE || 'cn');
        if (miniHosts.has(host)) pool(host).prepare();
      }
    },
    wsAgent(url) {
      const u = new URL(url);
      if (u.protocol === 'wss:' && !u.port && miniHosts.has(u.hostname)) return pool(u.hostname);
    },
    send(url, opts) {
      if (
        url === 'https://api.deepseek.com/v1/chat/completions' ||
        url === 'https://api.deepseek.com/v1/tools/asr'
      )
        return post(url, opts, pool(deepHost));
      return fetch(url, opts);
    },
    close() {
      for (const agent of agents.values()) agent.destroy();
    },
  };
}
