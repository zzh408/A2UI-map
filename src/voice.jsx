import React, { useRef, useState, useEffect } from 'react';
import { initialQuestion } from './protocol.mjs';
import { Icon } from './catalog.jsx';
import { convertRecording } from './audio.mjs';
import { LiveStrip } from './realtime.jsx';

const now = () => performance.now();
const ms = (t) => Math.round(t * 10) / 10;
const error = '本地服务未响应，请检查 start.cmd 是否仍在运行。';
export const status = (kind = 'page', speech) =>
  fetch('/api/status', {
    cache: 'no-store',
    headers: { 'X-A2UI-Prepare': kind, ...(speech ? { 'X-A2UI-Speech': speech } : {}) },
  })
    .then((r) => {
      if (!r.ok) throw Error(error);
      return r.json();
    })
    .catch(() => null);

// The upload event measures browser-to-localhost transfer, separately from
// the provider request timed by the backend. One abort signal covers both hops.
function upload(blob, ticket, revision, speech) {
  return new Promise((resolve, reject) => {
    const req = new XMLHttpRequest();
    req.open('POST', '/api/transcribe');
    req.responseType = 'json';
    req.timeout = 55000;
    req.setRequestHeader('Content-Type', blob.type.split(';')[0]);
    req.setRequestHeader('X-A2UI-Map', '1');
    if (speech) req.setRequestHeader('X-A2UI-Speech', speech);
    if (revision) req.setRequestHeader('X-A2UI-Config', revision);
    let uploaded;
    req.upload.onload = () => {
      uploaded = ms(now() - start);
    };
    req.onload = () =>
      req.status === 200 && req.response?.text
        ? resolve({ ...req.response, upload: uploaded })
        : reject(Error(req.response?.error || error));
    req.onerror = req.ontimeout = req.onabort = () => reject(Error(error));
    const cancel = () => req.abort();
    ticket.signal.addEventListener('abort', cancel, { once: true });
    req.onloadend = () => ticket.signal.removeEventListener('abort', cancel);
    const start = now();
    req.send(blob);
  });
}
function stopTracks(r) {
  r?.stream.getTracks().forEach((t) => t.stop());
}
function startTime(e) {
  // Chromium click time and performance.now() use the same time origin.
  return e.timeStamp > 0 && e.timeStamp <= now() ? e.timeStamp : now();
}
export default function Composer({ engine, state, close, config, setConfig, live, switching }) {
  const [text, setText] = useState(initialQuestion);
  const [mode, setMode] = useState('idle');
  const [elapsed, setElapsed] = useState(0);
  const [hasAudio, setHasAudio] = useState(false);
  const [playing, setPlaying] = useState(false);
  const mic = useRef(null),
    audio = useRef(null),
    started = useRef(0);
  useEffect(() => {
    engine.patch({ manual: mode !== 'idle' });
  }, [mode, engine]);
  useEffect(() => {
    if (live) audio.current?.pause();
  }, [live]);
  useEffect(() => {
    const release = () => {
      const r = mic.current;
      if (r) {
        r.onstop = null;
        stopTracks(r);
        mic.current = null;
      }
      const player = audio.current;
      if (player) {
        player.pause();
        URL.revokeObjectURL(player.src);
        audio.current = null;
      }
    };
    window.addEventListener('pagehide', release);
    return () => {
      window.removeEventListener('pagehide', release);
      release();
    };
  }, []);
  useEffect(() => {
    if (mode !== 'recording') return;
    const timer = setInterval(() => setElapsed(Math.floor((now() - started.current) / 1000)), 250);
    return () => clearInterval(timer);
  }, [mode]);

  async function infer(query, kind, ticket, start, details = {}, revision) {
    if (!engine.isCurrent(ticket)) return;
    if (!query.trim()) return engine.fail(ticket, '请输入景点筛选请求。');
    engine.patch({ busy: true, status: '正在请求模型…' });
    let data;
    try {
      const r = await fetch('/api/text', {
        method: 'POST',
        signal: ticket.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-A2UI-Map': '1',
          ...(revision ? { 'X-A2UI-Config': revision } : {}),
        },
        body: JSON.stringify({ text: query }),
      });
      data = await r.json();
      if (!engine.isCurrent(ticket)) return;
      if (!r.ok) return engine.fail(ticket, data.error || '模型请求失败，已保留原结果。');
    } catch {
      return engine.fail(ticket, error);
    }
    if (
      !Array.isArray(data.messages) ||
      data.messages.length !== 1 ||
      !['all', 'museum'].includes(data.intent) ||
      data.messages[0]?.updateDataModel?.value?.intent !== data.intent ||
      !Number.isFinite(data.model)
    )
      return engine.fail(ticket, '本地服务返回无效数据，已保留原结果。');
    engine.patch({ called: true });
    try {
      await engine.render(data.messages, kind, ticket, start, { ...details, model: data.model });
    } catch {
      engine.fail(ticket, '无法确认 A2UI 结果，请检查数据和页面版本。');
    }
  }
  function submit(e) {
    e.preventDefault();
    if (mode !== 'idle') return;
    const start = startTime(e);
    close();
    void infer(text, 'text', engine.begin(), start);
  }
  function listen() {
    const player = audio.current;
    if (!player) return;
    if (!player.paused) {
      player.pause();
      return;
    }
    if (player.ended) player.currentTime = 0;
    player.play().catch(() => engine.patch({ status: '回听失败，请换用支持此音频格式的浏览器。' }));
  }
  function keepAudio(blob) {
    if (audio.current) {
      audio.current.pause();
      URL.revokeObjectURL(audio.current.src);
    }
    const player = new Audio(URL.createObjectURL(blob));
    player.onplaying = () => setPlaying(true);
    player.onended = player.onpause = () => setPlaying(false);
    audio.current = player;
    setHasAudio(true);
  }
  async function finish(blob, ticket, start, current) {
    let pack = ms(now() - start);
    keepAudio(blob);
    if (!engine.isCurrent(ticket)) return;
    engine.patch({ partialAudio: { pack } });
    if (!current?.stt.ready)
      return engine.fail(ticket, current ? '录音可回听。' + current.stt.reason : '录音可回听。' + error);
    if (blob.size > 24 * 1024 * 1024) return engine.fail(ticket, '录音超过 24 MB，请录一段短语音。');
    if (current.stt.wav) {
      try {
        blob = await convertRecording(blob, current.stt.opus);
      } catch {
        return engine.fail(ticket, '无法将本次录音转换为 PCM WAV，请重试。');
      }
      if (!engine.isCurrent(ticket)) return;
      if (blob.size > 8 * 1024 * 1024)
        return engine.fail(ticket, '录音转换后超过 8 MiB，请录一段短语音。');
      pack = ms(now() - start);
      engine.patch({ partialAudio: { pack } });
    }
    engine.patch({ busy: true, status: '正在转写中文…' });
    try {
      const data = await upload(blob, ticket, current.revision, current.speech);
      if (!engine.isCurrent(ticket)) return;
      setText(data.text);
      engine.patch({ transcribed: true, partialAudio: { pack, upload: data.upload, stt: data.stt } });
      await infer(
        data.text,
        'voice',
        ticket,
        start,
        { pack, upload: data.upload, stt: data.stt, sttLabel: current.stt.label },
        current.revision,
      );
    } catch (e) {
      engine.fail(ticket, e.message);
    }
  }
  async function startRecording() {
    close();
    audio.current?.pause();
    const ticket = engine.begin();
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
      return engine.fail(ticket, '当前环境无法录音，请在本机 Chrome 或 Edge 中打开 localhost 版。');
    setMode('waiting');
    let stream;
    try {
      // Do not reuse the status loaded when the page first opened. The STT
      // provider also determines the required recording container.
      const captured = await status('voice', config?.speech);
      if (!engine.isCurrent(ticket)) {
        setMode('idle');
        return;
      }
      setConfig(captured);
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!engine.isCurrent(ticket)) {
        stream.getTracks().forEach((t) => t.stop());
        setMode('idle');
        return;
      }
      const mimeType = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ].find((t) => MediaRecorder.isTypeSupported(t));
      if (!mimeType) throw Error('format');
      const r = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 48000 });
      const chunks = [];
      mic.current = r;
      r.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      r.onerror = () => {
        r.onstop = null;
        stopTracks(r);
        mic.current = null;
        setMode('idle');
        engine.patch({ busy: false, status: '录音设备出错，请检查麦克风。' });
      };
      r.onstop = () => {
        stopTracks(r);
        mic.current = null;
        setMode('idle');
        const blob = new Blob(chunks, { type: mimeType });
        // A device ending unexpectedly must never trigger an upload.
        if (!r.manual) {
          engine.patch({ status: '录音意外中断，未发送音频。' });
          return;
        }
        const { ticket, start } = r.manual;
        if (!blob.size) return engine.fail(ticket, '没有录到声音，请重试。');
        void finish(blob, ticket, start, captured);
      };
      r.start();
      started.current = now();
      setElapsed(0);
      setMode('recording');
    } catch (e) {
      stream?.getTracks().forEach((t) => t.stop());
      mic.current = null;
      setMode('idle');
      engine.fail(
        ticket,
        e.name === 'NotAllowedError'
          ? '未获麦克风权限，请允许录音或使用文本。'
          : e.message === 'format'
            ? '浏览器不支持录音格式，请使用 Chrome 或 Edge。'
            : '未检测到可用的麦克风，请检查设备。',
      );
    }
  }
  function done(e) {
    const start = startTime(e);
    const r = mic.current;
    if (r?.state !== 'recording') return;
    setMode('stopping');
    r.manual = { start, ticket: engine.begin() };
    r.stop();
  }
  if (live) return <LiveStrip live={live} />;
  if (mode !== 'idle')
    return (
      <div className="compose micbar">
        <i />{' '}
        {mode === 'waiting'
          ? '等待麦克风权限…'
          : mode === 'stopping'
            ? '正在封装…'
            : '录音中 ' + elapsed + ' 秒'}
        <small>{config?.stt.ready ? config.stt.label + ' 转写' : '仅本机回听'}</small>
        <button disabled={mode !== 'recording'} onClick={done}>
          <Icon name="stop" size={12} />
          说完了
        </button>
      </div>
    );
  return (
    <form className="compose" onSubmit={submit} aria-busy={state.busy}>
      <input
        aria-label="文本请求"
        placeholder="输入景点请求"
        value={text}
        onFocus={() => {
          if (config?.model.ready) void status('text', config.speech);
        }}
        maxLength={300}
        onChange={(e) => setText(e.target.value)}
      />
      <button className="submit" type="submit" aria-label="提交" title="提交文本给模型" onClick={submit}>
        <Icon name="send" />
      </button>
      {hasAudio && (
        <button className="listen" type="button" onClick={listen}>
          {playing ? '暂停' : '回听'}
        </button>
      )}
      <button className="record" type="button" disabled={switching} onClick={startRecording}>
        <Icon name="mic" size={15} />
        开始录音
      </button>
    </form>
  );
}
