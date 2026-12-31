import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { SafeError } from './providers.mjs';

const unavailable = () =>
  new SafeError('Windows 中文识别不可用，请安装简体中文语音包，或手动选择云端。', 503);
const unknown = () => new SafeError('未听清完整请求，请重新录音或使用文字。', 422);

// The helper is persistent and has one ordered stream. Aborted turns still
// consume their own reply so they can never be mistaken for the next one.
export function createSpeech() {
  let worker,
    pending = [],
    booted = false;
  function close() {
    const child = worker;
    worker = null;
    booted = false;
    child?.kill();
    for (const job of pending.splice(0)) {
      clearTimeout(job.timer);
      job.reject(unavailable());
    }
  }
  function start() {
    if (worker) return;
    if (process.platform !== 'win32') throw unavailable();
    const code = readFileSync(new URL('./tools/windows-speech.ps1', import.meta.url), 'utf8');
    const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = (worker = spawn(
      exe,
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(code, 'utf16le').toString('base64'),
      ],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_API_KEY$/i.test(k))),
      },
    ));
    const fail = () => {
      if (worker === child) close();
    };
    child.once('error', fail);
    child.once('exit', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (s) => {
      if (worker !== child) return;
      if (!booted && s === 'ready') {
        booted = true;
        return;
      }
      const job = pending.shift();
      if (!job) return fail();
      clearTimeout(job.timer);
      if (s.startsWith('ok ')) job.resolve(Buffer.from(s.slice(3), 'base64'));
      else job.reject(s === 'unknown' ? unknown() : unavailable());
    });
  }
  async function request(op, data, signal) {
    signal?.throwIfAborted();
    if (pending.length >= 4) throw new SafeError('本机语音服务正忙，请稍后重试。', 429);
    start();
    const response = await new Promise((resolve, reject) => {
      pending.push({ resolve, reject, timer: setTimeout(close, 15000) });
      worker.stdin.write(op + Buffer.from(data).toString('base64') + '\n');
    });
    signal?.throwIfAborted();
    return response;
  }
  return {
    start,
    close,
    async recognize(data, signal) {
      const wav = Buffer.from(data);
      if (
        wav.length < 46 ||
        wav.length > 8 * 1024 * 1024 ||
        wav.length % 2 ||
        wav.toString('ascii', 0, 4) !== 'RIFF' ||
        wav.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
        wav.readUInt32LE(16) !== 16 ||
        wav.readUInt16LE(20) !== 1 ||
        wav.readUInt16LE(22) !== 1 ||
        wav.readUInt32LE(24) !== 16000 ||
        wav.readUInt32LE(28) !== 32000 ||
        wav.readUInt16LE(32) !== 2 ||
        wav.readUInt16LE(34) !== 16 ||
        wav.toString('ascii', 36, 40) !== 'data' ||
        wav.readUInt32LE(4) !== wav.length - 8 ||
        wav.readUInt32LE(40) !== wav.length - 44
      )
        throw new SafeError('本机转写需要 16 kHz 单声道 PCM WAV。', 415);
      const text = (await request('A', wav, signal)).toString('utf8').trim();
      if (!text || text.length > 300) throw unknown();
      return text;
    },
    async speak(text, signal) {
      const pcm = await request('S', text, signal);
      if (!pcm.length || pcm.length % 2 || pcm.length > 480000) throw unavailable();
      return pcm;
    },
  };
}
