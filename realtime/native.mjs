// Native speech-to-speech adapters. Only a validated tool result can change the map.
// The browser never sends tool arguments, provider credentials, model IDs or destinations.
const prompt =
  '你只控制一张市中心合成景点地图，使用简短中文。听到查询全部景点、步行参观或取消筛选时调用 filter_places，intent 为 all；只看博物馆用 museum。' +
  '无关、其他筛选或含糊时用 unknown。每次新请求都调用一次，改口以最新要求为准。' +
  '先调用再回答，只逐字播报工具返回的 reply，不要补充地点、坐标、距离、导航或路线。工具返回失败就不要发言。';
const tool = {
  name: 'filter_places',
  description: '按用户意图更新当前示意地图。仅允许全部景点、博物馆或无法识别。',
  parameters: {
    type: 'object',
    properties: { intent: { type: 'string', enum: ['all', 'museum', 'unknown'] } },
    required: ['intent'],
    additionalProperties: false,
  },
};

export function validIntent(name, raw) {
  if (name !== tool.name) return null;
  let args = raw;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).length !== 1 ||
    !Object.hasOwn(args, 'intent')
  )
    return null;
  return ['all', 'museum', 'unknown'].includes(args.intent) ? args.intent : null;
}
export function sessionMessage(r) {
  if (r.protocol === 'minicpm') {
    return {
      type: 'session.init',
      payload: {
        fc_duplex: true,
        generate_audio: true,
        system: {
          segments: [
            {
              kind: 'text',
              text: '中文市中心景点地图。听清新要求即刻调用一次 filter_places，不要等待或解释。全部景点、步行参观或取消筛选用 all，只看博物馆用 museum，其余用 unknown。优先处理最新插话。调用成功只简短读出 reply。禁止生成地点、路线或坐标。',
            },
          ],
          tools: [{ type: 'function', function: tool }],
        },
      },
    };
  }
  const session = { instructions: prompt };
  if (r.protocol === 'qwen') {
    // Qwen's session.tools[].function is nested. Realtime GA below
    // takes name, description and parameters directly on the tool.
    Object.assign(session, {
      modalities: ['text', 'audio'],
      turn_detection: { type: r.vad },
      input_audio_transcription: null,
      tools: [{ type: 'function', function: tool }],
      audio: {
        input: {
          format: {
            type: 'pcm',
            sample_rate: 16000,
            sample_format: 's16le',
            channels: 1,
            packing: 'interleaved',
            channel_layout: 'mono',
          },
        },
        output: { voice: r.voice, format: { type: 'pcm', sample_rate: 24000 } },
      },
    });
  } else {
    Object.assign(session, {
      type: 'realtime',
      output_modalities: ['audio'],
      tool_choice: 'auto',
      tools: [{ type: 'function', ...tool }],
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: 24000 },
          turn_detection: { type: 'server_vad', create_response: true, interrupt_response: true },
        },
        output: { voice: r.voice, format: { type: 'audio/pcm', rate: 24000 } },
      },
    });
  }
  return { type: 'session.update', session };
}
function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 256;
}
function outputPCM(encoded, float) {
  if (typeof encoded !== 'string' || !encoded || encoded.length > 2000000) return;
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length % (float ? 4 : 2)) return;
  if (!float) return bytes;
  const out = Buffer.alloc(bytes.length / 2);
  for (let i = 0; i < out.length; i += 2) {
    const sample = bytes.readFloatLE(i * 2);
    out.writeInt16LE(
      Number.isFinite(sample) ? Math.round(Math.max(-1, Math.min(1, sample)) * 32767) : 0,
      i,
    );
  }
  return out;
}

export function createNative(route, h) {
  const mini = route.protocol === 'minicpm';
  const seen = new Set();
  const starts = new Map();
  const units = new Map();
  const indices = new Map();
  const responses = new Set();
  let currentUnit = -1,
    unitNo = 0,
    frames = [],
    total = 0;
  let updated = false,
    started = false,
    active = null,
    spoken = -1,
    accepted = -1;
  let miniBlocked = false,
    waitingForTurn = false,
    turnEpoch = -1;
  function execute(call, epoch) {
    const intent = validIntent(call.name, call.arguments);
    if (epoch !== h.epoch() || epoch < 0 || miniBlocked) return { ok: false, reason: 'superseded' };
    if (intent !== 'all' && intent !== 'museum') {
      h.note(
        intent === 'unknown'
          ? '没能识别筛选，请说“全部景点”或“只看博物馆”。'
          : '工具参数无效，已保留原地图。',
      );
      return { ok: false, reason: 'invalid intent' };
    }
    if (!mini && accepted === epoch) return { ok: false, reason: 'already applied' };
    const reply = h.commit(intent);
    accepted = epoch;
    spoken = epoch;
    return { ok: true, reply };
  }
  function audio(base64, rate = 24000) {
    if (spoken !== h.epoch() || ![8000, 16000, 22050, 24000, 32000, 44100, 48000].includes(rate)) return;
    const pcm = outputPCM(base64, mini);
    if (pcm) h.audio(pcm, rate);
  }
  function interrupt(manual = false) {
    spoken = -1;
    if (mini) {
      miniBlocked = manual;
      return;
    }
    if (manual && active) h.send({ type: 'response.cancel' });
    waitingForTurn = false;
    turnEpoch = -1;
    active = null;
  }
  function miniReceive(e) {
    if (e.type === 'response.unit.started') {
      currentUnit = units.get(e.input_id) ?? -1;
      if (Number.isInteger(e.unit_index)) indices.set(e.unit_index, currentUnit);
      return;
    }
    const source = Number.isInteger(e.unit_index) ? (indices.get(e.unit_index) ?? -1) : currentUnit;
    const id = e.tool_call_id;
    if (e.type === 'response.tool_call.begin' && validId(id) && starts.size < 100) starts.set(id, source);
    if (e.type === 'response.tool_call.done' && validId(id) && !seen.has(id)) {
      const epoch = starts.get(id) ?? source;
      starts.delete(id);
      seen.add(id);
      if (e.error) {
        if (epoch === h.epoch()) h.note('实时工具调用解析失败，已保留原地图。');
        return;
      }
      const result = execute(e.call ?? {}, epoch);
      h.send({ type: 'input.tool_result', tool_call_id: id, content: JSON.stringify(result) });
    }
    if (e.type === 'response.spoken.delta' && source === h.epoch() && e.audio)
      audio(e.audio, e.sample_rate ?? 24000);
    if (e.type === 'response.spoken.end' && e.reason === 'turn_eos' && source === h.epoch()) spoken = -1;
  }
  // Qwen and OpenAI's GA Realtime WebSocket have different audio formats
  // but compatible function_call_output and response lifecycle events.
  function receiveTurn(e) {
    if (e.type === 'input_audio_buffer.speech_started') {
      interrupt();
      h.onset();
      turnEpoch = h.epoch();
      return;
    }
    if (e.type === 'input_audio_buffer.speech_stopped') {
      if (turnEpoch === h.epoch()) {
        waitingForTurn = true;
        h.settle();
      }
      return;
    }
    if (e.type === 'response.created') {
      if (
        waitingForTurn &&
        turnEpoch === h.epoch() &&
        validId(e.response?.id) &&
        !responses.has(e.response.id)
      ) {
        responses.add(e.response.id);
        waitingForTurn = false;
        active = { id: e.response.id, epoch: h.epoch(), calls: new Map(), names: new Map() };
      }
      return;
    }
    if (!active || active.epoch !== h.epoch()) return;
    const id = e.response_id ?? e.response?.id;
    if (id && id !== active.id) return;
    if (e.type === 'response.audio.delta' || e.type === 'response.output_audio.delta') {
      audio(e.delta);
      return;
    }
    if (e.type === 'response.output_item.added' && e.item?.type === 'function_call')
      active.names.set(e.item.call_id, e.item.name);
    const remember = (item) => {
      const cid = item.call_id;
      if (validId(cid) && !seen.has(cid) && active.calls.size < 8)
        active.calls.set(cid, { name: item.name ?? active.names.get(cid), arguments: item.arguments });
    };
    if (e.type === 'response.function_call_arguments.done') remember(e);
    if (e.type === 'response.output_item.done' && e.item?.type === 'function_call') remember(e.item);
    if (e.type !== 'response.done') return;
    const response = e.response ?? {};
    if (response.status && response.status !== 'completed') {
      if (response.status !== 'cancelled') h.note('实时回复没有完成，已保留原地图。');
      active = null;
      return;
    }
    for (const item of response.output ?? []) if (item.type === 'function_call') remember(item);
    const { calls, epoch } = active;
    active = null;
    if (!calls.size) {
      if (spoken !== epoch && accepted !== epoch) h.note('未收到有效地图工具调用，已保留原地图。');
      spoken = -1;
      return;
    }
    if (calls.size !== 1) h.note('一次收到多个请求，请重新说明筛选条件。');
    let resume = false;
    for (const [cid, call] of calls) {
      seen.add(cid);
      const result = calls.size === 1 ? execute(call, epoch) : { ok: false, reason: 'ambiguous' };
      h.send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: cid, output: JSON.stringify(result) },
      });
      resume ||= result.ok;
    }
    if (resume) {
      waitingForTurn = true;
      h.send({ type: 'response.create' });
    }
  }
  return {
    open() {
      if (mini) h.send(sessionMessage(route));
    },
    interrupt,
    receive(e) {
      if (e.type === 'error' || e.type === 'session.closed')
        return h.failure('实时服务拒绝或结束了会话，请检查账号权限、额度和配置。');
      if (!started) {
        if (e.type === 'session.created') {
          if (!mini) {
            if (!updated) h.send(sessionMessage(route));
            updated = true;
            return;
          }
        } else if (mini || !updated || e.type !== 'session.updated') return;
        started = true;
        h.ready();
        return;
      }
      if (mini) miniReceive(e);
      else receiveTurn(e);
    },
    pcm(frame) {
      if (!started) return;
      if (!mini) {
        h.send({ type: 'input_audio_buffer.append', audio: frame.toString('base64') });
        return;
      }
      // ModelBest requires one 16000-sample float32 LE unit every second,
      // including complete silence. Do not wait for unit.committed.
      frames.push(frame);
      total += frame.length;
      if (total < 32000) return;
      const input = Buffer.concat(frames, total);
      frames = [];
      total = 0;
      const out = Buffer.alloc(64000);
      for (let i = 0; i < 16000; i++) out.writeFloatLE(input.readInt16LE(i * 2) / 32768, i * 4);
      const input_id = 'unit_' + String(++unitNo).padStart(6, '0');
      units.set(input_id, h.epoch());
      h.send({ type: 'input.append', input: { input_id, audio_base64: out.toString('base64') } });
    },
  };
}
