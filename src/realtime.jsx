import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from './catalog.jsx';

// The worklet and output nodes share a clock, not an audio path. Ending or
// interrupting an answer never reconnects speaker output to microphone input.
function conversation(engine, settings, closed, click) {
  let lastSignal,
    speechEnd,
    connectMs,
    firstSound = true;
  let ctx,
    stream,
    source,
    capture,
    socket,
    timer,
    started,
    ended = false,
    epoch = 0,
    pending = 0,
    frames = 0;
  let next = 0,
    utterance;
  const outputs = new Set();
  const subscribers = new Set();
  let snapshot = { phase: '等待麦克风', seconds: 0, level: 0, ready: false };
  const patch = (changes) => {
    if (ended) return;
    snapshot = { ...snapshot, ...changes };
    for (const notify of subscribers) notify();
  };
  const control = (type) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type }));
  };
  function flush() {
    firstSound = true;
    next = 0;
    for (const node of outputs) {
      node.onended = null;
      try {
        node.stop();
      } catch {}
      node.disconnect();
    }
    outputs.clear();
    if (utterance) {
      utterance.onend = utterance.onerror = null;
      utterance = null;
      window.speechSynthesis.cancel();
    }
  }
  function stop(message = '') {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    flush();
    if (capture) {
      capture.port.onmessage = null;
      capture.port.close();
      capture.disconnect();
    }
    source?.disconnect();
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close().catch(() => {});
    control('end');
    socket?.close();
    closed();
    engine.patch({ status: message });
  }
  function interrupt() {
    if (ended || !snapshot.ready) return;
    flush();
    pending++;
    control('interrupt');
    patch({ phase: '正在听' });
    engine.patch({ status: '' });
  }
  function play(encoded, rate) {
    const raw = atob(encoded);
    if (!raw.length || raw.length % 2 || !Number.isInteger(rate) || rate < 8000 || rate > 48000)
      throw Error();
    const pcm = new DataView(Uint8Array.from(raw, (c) => c.charCodeAt(0)).buffer);
    const buf = ctx.createBuffer(1, raw.length / 2, rate);
    const out = buf.getChannelData(0);
    for (let i = 0; i < out.length; i++) out[i] = pcm.getInt16(i * 2, true) / 32768;
    let offset = 0;
    if (firstSound) {
      const sample = out.findIndex((v) => Math.abs(v) > 0.001);
      if (sample < 0) return;
      firstSound = false;
      offset = Math.max(0, sample / rate - 0.025);
    }
    const at = Math.max(next, ctx.currentTime + 0.015);
    next = at + buf.duration - offset;
    if (next - ctx.currentTime > 12) return stop('语音播放积压，通话已结束。');
    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.connect(ctx.destination);
    outputs.add(node);
    node.onended = () => {
      node.disconnect();
      if (outputs.delete(node) && !outputs.size) patch({ phase: '正在听' });
    };
    node.start(at, offset);
    if (snapshot.phase !== '播报中') patch({ phase: '播报中' });
  }
  function speak(text) {
    const synth = window.speechSynthesis;
    const local = synth?.getVoices().filter((v) => v.localService && /^zh(-|_|$)/i.test(v.lang));
    const voice = local?.find((v) => /^zh[-_]CN$/i.test(v.lang)) ?? local?.[0];
    const unavailable = () => {
      utterance = null;
      patch({ phase: '正在听' });
      engine.patch({ status: '未能使用本机中文语音，地图仍可操作。' });
    };
    if (!voice || !window.SpeechSynthesisUtterance) return unavailable();
    flush();
    utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.onerror = unavailable;
    utterance.onend = () => {
      utterance = null;
      patch({ phase: '正在听' });
    };
    patch({ phase: '播报中' });
    synth.speak(utterance);
  }
  function attach(rate) {
    if (capture || ![16000, 24000].includes(rate)) throw Error();
    source = ctx.createMediaStreamSource(stream);
    capture = new AudioWorkletNode(ctx, 'map-microphone', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { rate },
    });
    capture.onprocessorerror = () => stop('麦克风采样中断，通话已结束。');
    capture.port.onmessage = ({ data }) => {
      if (ended || socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > rate * 2) return stop('本机音频传输积压，通话已结束。');
      socket.send(data);
      const pcm = new Int16Array(data);
      let energy = 0;
      for (const sample of pcm) energy += sample * sample;
      if (energy / pcm.length > (32768 * 0.006) ** 2) {
        const last = pcm.findLastIndex((s) => Math.abs(s) > 164);
        lastSignal = performance.now() - (1000 * (pcm.length - 1 - last)) / rate;
      }
      if (++frames % 3 === 0) {
        let peak = 0;
        for (const sample of pcm) peak = Math.max(peak, Math.abs(sample));
        patch({ level: Math.min(1, peak / 7500) });
      }
    };
    source.connect(capture);
    // The worklet leaves this channel silent. A live destination also keeps
    // rendering active while the model is playing an answer.
    capture.connect(ctx.destination);
    started = performance.now();
    connectMs = Math.round(started - click);
    timer = setInterval(() => patch({ seconds: Math.floor((performance.now() - started) / 1000) }), 1000);
    patch({ phase: '正在听', ready: true });
  }
  function inbound(m) {
    if (ended) return;
    if (m.type === 'error') return stop(m.message);
    if (!Number.isInteger(m.epoch) || m.epoch < epoch) return;
    if (m.type === 'ready') {
      if (m.localVoice) window.speechSynthesis?.getVoices();
      return attach(m.rate);
    }
    if (m.type === 'interrupted') {
      epoch = m.epoch;
      pending = Math.max(0, pending - 1);
      return;
    }
    // Ignore buffered replies until the server has acknowledged *all* local
    // interruptions. Each new utterance has its own increasing generation.
    if (pending) return;
    if (m.type === 'onset') {
      epoch = m.epoch;
      speechEnd = undefined;
      flush();
      patch({ phase: '正在听' });
      engine.patch({ status: '' });
      return;
    }
    if (m.epoch !== epoch) return;
    if (m.type === 'settle') {
      speechEnd = lastSignal;
      patch({ phase: '处理中' });
      return;
    }
    if (m.type === 'audio') return play(m.pcm, m.rate);
    if (m.type === 'speak') return speak(m.text);
    if (m.type === 'notice') {
      flush();
      patch({ phase: '正在听' });
      engine.patch({ status: m.message });
      return;
    }
    if (m.type !== 'result') return;
    if (
      !['all', 'museum'].includes(m.intent) ||
      !Array.isArray(m.messages) ||
      m.messages.length !== 1 ||
      m.messages[0]?.updateDataModel?.value?.intent !== m.intent
    )
      throw Error();
    const ticket = engine.begin();
    patch({ phase: '正在听' });
    engine.patch({ called: true, ...(Number.isFinite(m.details?.stt) ? { transcribed: true } : {}) });
    // Freeze the last active mic frame on settle. The test harness also
    // measures from a separately scheduled source waveform outside the app.
    void engine
      .render(m.messages, 'realtime', ticket, speechEnd, {
        estimated: Number.isFinite(speechEnd),
        connectMs,
        provider: settings.label,
        mode: settings.mode,
        stt: m.details?.stt,
        model: m.details?.model,
      })
      .catch(() => engine.fail(ticket, '无法确认实时地图结果，请检查页面与数据版本。'));
  }
  async function start() {
    try {
      ctx = new AudioContext({ latencyHint: 'interactive' });
      if (!ctx.audioWorklet || !navigator.mediaDevices?.getUserMedia)
        return stop('实时录音需要本机 Chrome 或 Edge 的麦克风与 AudioWorklet 支持。');
      await ctx.resume();
      if (ended) return;
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (ended) {
        mic.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = mic;
      for (const track of stream.getAudioTracks())
        track.onended = () => stop('麦克风已断开，通话已结束。');
      patch({ phase: '连接中' });
      await ctx.audioWorklet.addModule('/capture.worklet.js');
      if (ended) return;
      socket = new WebSocket(
        'ws://' + location.host + '/api/realtime' + (settings.windows ? '/windows' : ''),
        'a2ui-map.v1',
      );
      socket.onmessage = ({ data }) => {
        try {
          inbound(JSON.parse(data));
        } catch {
          stop('无法处理实时语音数据，已结束通话。');
        }
      };
      socket.onclose = socket.onerror = () => stop('本机实时连接已断开，已停止录音。');
    } catch (e) {
      stop(
        e.name === 'NotAllowedError'
          ? '未获麦克风权限，请允许录音或使用文本。'
          : stream
            ? '无法启动实时采样，请检查本机服务并刷新页面。'
            : '未能启动麦克风，请检查设备及浏览器权限。',
      );
    }
  }
  return {
    start,
    stop,
    interrupt,
    settings,
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    snapshot: () => snapshot,
  };
}

export function useConversation(engine, settings, close) {
  const current = useRef(null);
  const [live, setLive] = useState(null);
  useEffect(() => {
    const stop = () => current.current?.stop();
    engine.onLocalFilter = () => current.current?.interrupt();
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('pagehide', stop);
      delete engine.onLocalFilter;
      stop();
    };
  }, [engine]);
  function launch(event) {
    close();
    if (current.current || engine.state.manual) return;
    if (!settings?.ready) {
      engine.patch({ status: settings?.reason || '请检查 start.cmd 是否正在运行并刷新页面。' });
      return;
    }
    engine.begin();
    const session = conversation(
      engine,
      settings,
      () => {
        current.current = null;
        setLive(null);
      },
      event.timeStamp || performance.now(),
    );
    current.current = session;
    setLive(session);
    void session.start();
  }
  return { live, launch };
}
const idleSubscribe = () => () => {};
const idleSnapshot = () => null;
export function LiveButton({ live, launch, settings, manual }) {
  const state = useSyncExternalStore(live?.subscribe ?? idleSubscribe, live?.snapshot ?? idleSnapshot);
  const mode = settings?.mode || '全双工';
  const title =
    settings?.label +
    ' · ' +
    mode +
    ' · ' +
    (settings?.ready
      ? settings.windows
        ? '本机分句识别和播报，仅转写文字发送给模型'
        : '持续发送麦克风音频至所选服务'
      : settings?.reason);
  return (
    <button
      className="duplex-start"
      onPointerEnter={() => {
        if (!live && settings?.ready)
          void fetch('/api/status', {
            cache: 'no-store',
            headers: {
              'X-A2UI-Prepare': 'realtime',
              'X-A2UI-Speech': settings.windows ? 'windows' : 'cloud',
            },
          })
            .then((r) => r.body?.cancel())
            .catch(() => {});
      }}
      disabled={manual || Boolean(live && !state?.ready)}
      onClick={live ? live.interrupt : launch}
      title={live ? '打断当前播报，继续录音' : settings ? title : '正在读取实时语音设置'}
    >
      <Icon name="wave" size={16} />
      {live ? (state?.ready ? '打断' : '准备中') : mode}
    </button>
  );
}
export function LiveStrip({ live }) {
  const { phase, seconds, level, ready } = useSyncExternalStore(live.subscribe, live.snapshot);
  const time = [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
  return (
    <div className="compose duplex" data-ready={String(ready)}>
      <span className="level" aria-label={ready ? '麦克风持续录音' : '正在准备麦克风'} role="img">
        {[6, 14, 20, 11, 7].map((n, i) => (
          <i key={i} style={{ height: Math.round(3 + n * level) }} />
        ))}
      </span>
      <b>{live.settings.label}</b>
      <span role="status">{phase}</span>
      <time>{time}</time>
      <button className="end-call" onClick={() => live.stop()}>
        <Icon name="stop" size={12} />
        结束对话
      </button>
    </div>
  );
}
