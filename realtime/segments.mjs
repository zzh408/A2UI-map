import { classify, transcribe, SafeError } from '../providers.mjs';
import { pcmWav } from '../src/audio.mjs';

// Optional, explicitly selected speech synthesis. Only the local count and
// filter label leave the server, never a free-form answer supplied by a model.
async function streamReply(route, reply, signal, send, audio) {
  const response = await send('https://api.deepseek.com/v1/tools/tts', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + route.combo.DEEPSEEK_API_KEY.trim(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text: reply, voice_id: route.voice, format: 'pcm' }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    redirect: 'error',
  });
  if (
    !response.ok ||
    !response.body ||
    response.headers.get('content-type')?.split(';')[0] !== 'audio/pcm'
  ) {
    await response.body?.cancel();
    throw Error();
  }
  let remainder = Buffer.alloc(0),
    length = 0;
  for await (const chunk of response.body) {
    if (signal.aborted) return;
    length += chunk.length;
    if (length > 48000 * 10) throw Error();
    const bytes = Buffer.concat([remainder, chunk]);
    const boundary = bytes.length - (bytes.length % 2);
    for (let i = 0; i < boundary; i += 4800)
      audio(bytes.subarray(i, Math.min(i + 4800, boundary)), 24000);
    remainder = bytes.subarray(boundary);
  }
  if (!length || remainder.length) throw Error();
}

// Simple local energy gate for interruption on MiniCPM and for providers
// accepting files. It never guesses a semantic intent from speech or text.
export function activity(route, onset, settle, complete) {
  let active = false,
    quiet = 0,
    high = 0,
    window = [],
    frames = [];
  function reset() {
    active = false;
    quiet = 0;
    high = 0;
    window = [];
    frames = [];
  }
  return {
    reset,
    pcm(frame) {
      let squares = 0;
      for (let i = 0; i < frame.length; i += 2) squares += (frame.readInt16LE(i) / 32768) ** 2;
      const loud = Math.sqrt(squares / (frame.length / 2)) >= route.threshold;
      if (!active) {
        window.push(frame);
        if (window.length > 8) window.shift();
        high = loud ? high + 1 : 0;
        if (high < 2) return;
        active = true;
        frames = window;
        window = [];
        onset();
      } else {
        if (complete) frames.push(frame);
        quiet = loud ? 0 : quiet + 40;
        if (quiet >= route.silence || (complete && frames.length >= 750)) {
          const segment = frames;
          reset();
          settle();
          if (complete) complete(segment);
        }
      }
    },
  };
}

export function createSegments(route, h, send) {
  let task;
  const vad = activity(
    route,
    () => {
      task?.abort();
      route.combo.prepareText?.();
      h.onset();
    },
    h.settle,
    async (frames) => {
      const epoch = h.epoch();
      task = new AbortController();
      const signal = task.signal;
      try {
        const wav = pcmWav(Buffer.concat(frames));
        const t = performance.now();
        const text = await transcribe(route.combo, wav, 'audio/wav', signal, send);
        if (signal.aborted || epoch !== h.epoch()) return;
        const mid = performance.now();
        const intent = await classify(route.combo, text, signal, send);
        if (signal.aborted || epoch !== h.epoch()) return;
        const reply = h.commit(intent, {
          stt: Math.round(mid - t),
          model: Math.round(performance.now() - mid),
        });
        if (route.tts === 'windows') {
          try {
            const pcm = await route.combo.windowsSpeech.speak(reply, signal);
            if (!signal.aborted && epoch === h.epoch()) h.audio(pcm, 24000);
          } catch {
            if (!signal.aborted && epoch === h.epoch())
              h.note('本机中文播报失败，请检查 Windows 中文语音包。地图已更新。');
          }
        } else if (route.tts === 'deepseek') {
          try {
            await streamReply(route, reply, signal, send, (pcm, rate) => {
              if (!signal.aborted && epoch === h.epoch()) h.audio(pcm, rate);
            });
          } catch {
            if (!signal.aborted && epoch === h.epoch())
              h.note('DeepSeek 语音合成失败，请检查权限或网络。地图已更新。');
          }
        } else h.speak(reply);
      } catch (e) {
        if (!signal.aborted && epoch === h.epoch())
          h.note(e instanceof SafeError ? e.message : '本轮语音处理失败，已保留地图。');
      }
    },
  );
  return {
    pcm: vad.pcm,
    interrupt() {
      task?.abort();
      vad.reset();
    },
  };
}
