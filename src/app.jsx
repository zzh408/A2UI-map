import React, { useState, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { A2uiSurface } from '@a2ui/react';
import { MessageProcessor } from '@a2ui/web_core/v1_0';
import geo from '../data/downtown.geojson';
import { initial, initialQuestion, update, surfaceId, pickPlaces } from './protocol.mjs';
import { Icon, createMapCatalog, Selection, project } from './catalog.jsx';
import Composer, { status } from './voice.jsx';
import { LiveButton, useConversation } from './realtime.jsx';

const local = location.protocol === 'file:' || document.documentElement.hasAttribute('data-offline');
const clock = () => performance.now();
const round = (x) => Math.round(x * 10) / 10;
const frame = () => new Promise((r) => requestAnimationFrame(r));
const $ = (q) => document.querySelector(q);
const kinds = { replay: '回放', text: '真实文本', voice: '真实语音', filter: '本地筛选' };
if (!local) kinds.realtime = '实时更新';
const format = (x) => (x === undefined ? '未实测' : x + ' ms');

// A resolved SDK message alone is insufficient. Wait for the actual marks,
// bound rows and the hit-testable SDK button, then allow a paint.
function ready(model) {
  const expected = pickPlaces(geo, model.intent);
  const rows = [...document.querySelectorAll('.place')];
  const markers = [...document.querySelectorAll('.marker')];
  const b = $('.a2ui-button'),
    box = b?.getBoundingClientRect();
  if (
    !box?.width ||
    !box.height ||
    b.disabled ||
    b.textContent.trim() !== model.label ||
    !b.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) ||
    $('.count strong')?.textContent !== String(expected.length) ||
    $('.count')?.dataset.intent !== model.intent ||
    rows.length !== expected.length ||
    markers.length !== expected.length
  )
    return false;
  const list = $('a2ui-list'),
    map = $('.map');
  if (!list?.clientHeight || !map?.clientHeight || list.inert || $('.trace')) return false;
  return expected.every(
    (p, i) =>
      [rows[i], markers[i]].every(
        (el) =>
          el.dataset.id === p.id &&
          el.dataset.coords === p.coordinates.join(',') &&
          el.getBoundingClientRect().width > 0,
      ) &&
      rows[i].textContent.includes(p.name) &&
      markers[i].getAttribute('transform') === 'translate(' + project(p.coordinates).join(' ') + ')',
  );
}
function createController() {
  let notify = () => {},
    serial = 0,
    request,
    errors = [],
    history = [],
    surface;
  let state = { trace: [], timings: {}, kind: 'replay', status: '', busy: false };
  const patch = (changes) => {
    state = { ...state, ...changes };
    notify(state);
  };
  const log = (msg) => {
    history = [...history, structuredClone(msg)];
  };
  const processor = new MessageProcessor(
    [createMapCatalog()],
    (action) => {
      log({ version: '1.0', action });
      if (
        action.surfaceId !== surfaceId ||
        action.name !== 'filterPlaces' ||
        action.sourceComponentId !== 'filter' ||
        !['museum', 'all'].includes(action.context?.intent)
      )
        return;
      engine.onLocalFilter?.();
      const ticket = begin();
      render([update(geo, action.context.intent)], 'filter', ticket).catch((e) =>
        fail(ticket, e.message),
      );
    },
    { errorHandler: (err) => errors.push(err) },
  );
  function begin() {
    serial++;
    request?.abort();
    request = new AbortController();
    patch({ busy: false, status: '', active: serial });
    return { serial, signal: request.signal };
  }
  function fail(ticket, status) {
    if (ticket.serial === serial) patch({ busy: false, status });
  }
  async function render(messages, kind, ticket, start, details = {}) {
    if (ticket.serial !== serial) return;
    const model = messages.at(-1).updateDataModel.value;
    if (JSON.stringify(messages.at(-1)) !== JSON.stringify(update(geo, model.intent)))
      throw Error('返回数据与地图不一致');
    errors = [];
    let t0;
    for (const message of messages) {
      log(message);
      t0 ??= clock();
      errors.push(...processor.processMessagesWithErrors([message]));
    }
    if (errors.length) throw Error('A2UI 消息校验失败');
    const current = processor.getSurface(surfaceId);
    if (!current || (surface && surface !== current) || processor.getSurfaces().size !== 1)
      throw Error('Surface 异常');
    surface = current;
    patch({
      surface,
      trace: history,
      intent: model.intent,
      kind,
      revision: ticket.serial,
      status: '',
      busy: false,
    });
    for (let n = 0; n < 180; n++) {
      await frame();
      if (ticket.serial !== serial) return;
      if (!ready(model)) continue;
      await frame();
      if (ticket.serial !== serial) return;
      if (!ready(model)) continue;
      const end = clock();
      const result = {
        intent: model.intent,
        total: round(end - (start ?? t0)),
        render: round(end - t0),
        ...details,
      };
      patch({
        timings: { ...state.timings, [kind]: result },
        last: kind,
        measured: ticket.serial,
        ...(kind === 'voice' ? { partialAudio: null } : {}),
      });
      return;
    }
    throw Error('未能确认地图和控件可用，未计时');
  }
  return {
    get state() {
      return state;
    },
    connect(set) {
      notify = set;
      const ticket = begin();
      render(initial(geo), 'replay', ticket).catch((e) => fail(ticket, e.message));
    },
    begin,
    fail,
    render,
    patch,
    isCurrent: (ticket) => ticket.serial === serial,
  };
}
const engine = createController();
function Trace({ state }) {
  const realtime = state.timings.realtime;
  return (
    <section className="trace" aria-label="消息与计时" tabIndex={0}>
      <div className="timings">
        {Object.entries(kinds).map(([key, title]) => (
          <div key={key}>
            <span>
              {key === 'realtime' && realtime ? (realtime.estimated ? '话尾至地图≈' : '实时渲染') : title}
            </span>
            <b data-time={key}>{format(state.timings[key]?.total)}</b>
          </div>
        ))}
      </div>
      {!local && (
        <p>
          {realtime ? (
            <>
              {realtime.provider} · {realtime.mode} · {realtime.intent} · A2UI 消息到可用{' '}
              {format(realtime.render)} · 连接 {format(realtime.connectMs)} ·{' '}
              {realtime.estimated
                ? '估算话尾至地图可用 ' + format(realtime.total)
                : '未检测到话尾，仅计渲染'}
              {Number.isFinite(realtime.stt) && (
                <>
                  {' '}
                  · 转写 {format(realtime.stt)} · 模型 {format(realtime.model)}
                </>
              )}
            </>
          ) : (
            '实时语音未实测'
          )}
        </p>
      )}
      {['text', 'voice'].map((k) => {
        const t = state.timings[k];
        return (
          t && (
            <p key={k}>
              {kinds[k]} · {t.intent} ·{' '}
              {k === 'voice' && (
                <>
                  封装 {format(t.pack)} · 上传 {format(t.upload)} · 转写 {format(t.stt)} ·{' '}
                </>
              )}
              模型 {format(t.model)} · A2UI 处理与渲染 {format(t.render)}
              {t.sttLabel && ' · ' + t.sttLabel + ' 转写'}
            </p>
          )
        );
      })}
      {state.partialAudio && (
        <p>
          最近录音（链路未完成） · 封装 {format(state.partialAudio.pack)} · 上传{' '}
          {format(state.partialAudio.upload)} · 转写 {format(state.partialAudio.stt)}
        </p>
      )}
      <p>
        中文转写{state.transcribed ? '已调用' : '未实测'} · 模型{state.called ? '已调用' : '未实测'}
      </p>
      {[...state.trace].reverse().map((msg, i) => (
        <details key={state.trace.length - i}>
          <summary>
            #{state.trace.length - i}　{msg.action ? '↑ action' : '↓ ' + Object.keys(msg)[1]}
            {msg.action && (
              <b>
                {msg.action.name} → {msg.action.context.intent}
              </b>
            )}
            {msg.updateDataModel && (
              <b>
                {msg.updateDataModel.value.intent} · {msg.updateDataModel.value.count} 处
              </b>
            )}
          </summary>
          <pre>{JSON.stringify(msg, null, 2)}</pre>
        </details>
      ))}
    </section>
  );
}
function App() {
  const [big, setBig] = useState(false),
    [open, setOpen] = useState(false);
  const [state, setState] = useState(engine.state);
  const [config, setConfig] = useState(null);
  const [switching, setSwitching] = useState(false);
  async function switchSpeech() {
    const speech = config.speech === 'windows' ? 'cloud' : 'windows';
    setSwitching(true);
    const next = await status('realtime', speech);
    setSwitching(false);
    if (next?.speech !== speech) return engine.patch({ status: '语音配置已更改，请刷新页面。' });
    setConfig(next);
    engine.patch({
      status:
        speech === 'windows'
          ? 'Windows 本机识别和播报，转写文字交给 ' + (next.model.label || '所选模型') + '。'
          : '已选云端。录音由 ' +
            (next.stt.label || '所选转写服务') +
            ' 转写，实时语音使用 ' +
            next.realtime.label +
            '。',
    });
  }
  const { live: conversation, launch } = useConversation(engine, config?.realtime, () => setOpen(false));
  const [selected, select] = useState(null);
  useLayoutEffect(() => engine.connect(setState), []);
  useLayoutEffect(() => {
    if (!local) void status().then(setConfig);
  }, []);
  useLayoutEffect(() => {
    const list = $('a2ui-list');
    if (list) list.inert = open;
  }, [open, state.revision]);
  useLayoutEffect(() => {
    select(null);
    setOpen(false);
    const list = $('a2ui-list');
    if (list) list.scrollTop = 0;
  }, [state.revision]);
  function choose(id, fromMap) {
    select(id);
    setOpen(false);
    if (fromMap)
      requestAnimationFrame(() => {
        const row = document.querySelector('.place[data-id="' + id + '"]'),
          list = $('a2ui-list');
        if (row && list)
          list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top;
      });
  }
  const live = ['voice', 'text', 'realtime'].includes(state.kind);
  const badge =
    conversation && state.kind === 'replay'
      ? conversation.settings.mode + ' · 地图为本地回放'
      : conversation && state.kind === 'filter'
        ? '对话中 · 本地筛选'
        : live
          ? kinds[state.kind] + ' · 已调用模型'
          : state.kind === 'filter' && state.called
            ? '本地筛选 · 本次未调用模型'
            : 'A2UI 消息回放，未调用模型';
  return (
    <main
      className={big ? 'large' : ''}
      data-mode={state.kind}
      data-revision={state.revision}
      data-measured={state.measured}
    >
      <header>
        {config?.speech ? (
          <button
            className="speech-mode"
            data-speech={config.speech}
            disabled={!!conversation || state.manual || state.busy || switching}
            title={
              config.speech === 'windows'
                ? 'Windows 识别，' + config.model.label + ' 判断。点击切换到纯云端'
                : '纯云端 · ' + config.realtime.label + '。点击切换到本机辅助'
            }
            onClick={switchSpeech}
          >
            {config.speech === 'windows' ? '加速' : '云端'}
            <span aria-hidden="true">⇄</span>
          </button>
        ) : (
          <span className="logo">
            <Icon name="map" size={22} />
          </span>
        )}
        <div>
          <h1>市中心漫步</h1>
          <div className="mode">{badge}</div>
        </div>
        {!local && (
          <LiveButton
            live={conversation}
            launch={launch}
            settings={config?.realtime}
            manual={state.manual || switching}
          />
        )}
        <label className="size">
          <select
            aria-label="画布尺寸"
            value={big ? '480' : '400'}
            onChange={(e) => setBig(e.target.value === '480')}
          >
            <option value="400">400 × 540</option>
            <option value="480">480 × 640</option>
          </select>
          <Icon name="down" size={13} />
        </label>
      </header>
      {local ? (
        <div className="question">
          <Icon name="chat" />
          {initialQuestion}
        </div>
      ) : (
        <Composer
          state={state}
          engine={engine}
          close={() => setOpen(false)}
          config={config}
          setConfig={setConfig}
          switching={switching}
          live={conversation}
        />
      )}
      {state.status && (
        <aside role="status">
          {state.status}
          <button aria-label="关闭提示" onClick={() => engine.patch({ status: '' })}>
            <Icon name="close" />
          </button>
        </aside>
      )}
      <section className="surface" data-surface={state.surface?.id}>
        <Selection.Provider value={{ selected, choose }}>
          {state.surface && <A2uiSurface surface={state.surface} />}
        </Selection.Provider>
      </section>
      {open && <Trace state={state} />}
      <button
        className="footer"
        aria-expanded={open}
        onClick={() => {
          if (state.status && !state.busy) engine.patch({ status: '' });
          setOpen(!open);
        }}
      >
        <Icon name="wire" size={17} /> A2UI 消息 <b>{state.trace.length}</b>
        <span>
          <Icon name="clock" size={13} />
          {state.measured === state.revision && state.last
            ? (state.last === 'realtime'
                ? state.timings.realtime.estimated
                  ? '话尾至地图 ≈'
                  : '实时渲染'
                : kinds[state.last]) +
              ' ' +
              format(state.timings[state.last].total)
            : '正在渲染'}
        </span>
        <Icon name="down" size={15} />
      </button>
    </main>
  );
}
createRoot(document.getElementById('app')).render(<App />);
