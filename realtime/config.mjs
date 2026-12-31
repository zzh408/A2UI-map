import { configStatus, SafeError } from '../providers.mjs';

const labels = {
  minicpm: 'MiniCPM',
  qwen: 'Qwen',
  openai: 'OpenAI',
  compatible: '自定义',
  deepseek: 'DeepSeek',
  pipeline: '组合模型',
};
const bad = (msg) => {
  throw new SafeError(msg, 503);
};
function value(env, field, fallback = '') {
  const v = env[field]?.trim() || fallback;
  if (!v || /[\x00-\x1f\x7f]/.test(v)) bad('请在 .env 填写 ' + field + ' 并重启。');
  return v;
}
function choice(env, field, values, fallback) {
  const v = value(env, field, fallback);
  if (!values.includes(v)) bad('请检查 .env 中的 ' + field + '。');
  return v;
}
function range(env, field, fallback, min, max) {
  const n = Number(value(env, field, String(fallback)));
  if (!Number.isFinite(n) || n < min || n > max) bad('请检查 .env 中的 ' + field + '。');
  return n;
}
export function realtimeRoute(env) {
  if (env.SPEECH_ACCELERATION === 'windows') {
    const { model } = configStatus(env);
    if (!model.ready) bad(model.reason);
    return {
      provider: 'windows',
      label: '本机 + ' + model.label,
      rate: 16000,
      maxSeconds: range(env, 'REALTIME_MAX_SECONDS', 300, 10, 1800),
      threshold: range(env, 'REALTIME_VAD_RMS', 0.018, 0.001, 0.2),
      silence: range(env, 'WINDOWS_SILENCE_MS', 280, 240, 2000),
      protocol: 'pipeline',
      combo: env,
      tts: 'windows',
    };
  }
  const provider = choice(env, 'REALTIME_PROVIDER', Object.keys(labels), 'minicpm');
  const label = labels[provider];
  const maxSeconds = range(env, 'REALTIME_MAX_SECONDS', 300, 10, 1800);
  const threshold = range(env, 'REALTIME_VAD_RMS', 0.018, 0.001, 0.2);
  const silence = range(env, 'REALTIME_SILENCE_MS', 560, 240, 2000);
  const settings = { provider, label, maxSeconds, threshold, silence, rate: 16000 };
  if (provider === 'pipeline' || provider === 'deepseek') {
    const combo =
      provider === 'deepseek' ? { ...env, MODEL_PROVIDER: 'deepseek', STT_PROVIDER: 'deepseek' } : env;
    const { model, stt } = configStatus(combo);
    if (!model.ready) bad(model.reason);
    if (!stt.ready) bad(stt.reason);
    const tts = choice(env, 'SEGMENT_TTS', ['local', 'deepseek'], 'local');
    let voice;
    if (tts === 'deepseek') {
      value(env, 'DEEPSEEK_API_KEY');
      voice = choice(env, 'DEEPSEEK_VOICE', ['stella', 'tide'], 'stella');
    }
    return { ...settings, protocol: 'pipeline', combo, tts, voice };
  }
  let protocol = provider,
    base,
    key,
    model,
    voice;
  if (provider === 'minicpm') {
    key = value(env, 'MODELBEST_API_KEY');
    model = value(env, 'MINICPM_MODEL', 'MiniCPM-o-5.5');
    base = 'wss://api.modelbest.' + choice(env, 'MINICPM_SITE', ['cn', 'ai'], 'cn') + '/v1/realtime';
  } else if (provider === 'qwen') {
    key = value(env, 'DASHSCOPE_API_KEY');
    const workspace = value(env, 'QWEN_WORKSPACE_ID');
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(workspace))
      bad('QWEN_WORKSPACE_ID 只能填写业务空间 ID。');
    const region = choice(env, 'QWEN_REGION', ['cn-beijing', 'ap-southeast-1'], 'cn-beijing');
    base = 'wss://' + workspace + '.' + region + '.maas.aliyuncs.com/api-ws/v1/realtime';
    model = value(env, 'QWEN_MODEL', 'qwen3.8-omni-flash-realtime');
    voice = value(env, 'QWEN_VOICE', 'Tina');
  } else if (provider === 'openai') {
    key = value(env, 'OPENAI_REALTIME_API_KEY');
    model = value(env, 'OPENAI_REALTIME_MODEL', 'gpt-realtime-2.1');
    voice = value(env, 'OPENAI_REALTIME_VOICE', 'marin');
    base = 'wss://api.openai.com/v1/realtime';
  } else {
    protocol = choice(env, 'REALTIME_PROTOCOL', ['openai', 'qwen', 'minicpm'], 'openai');
    model = value(env, 'REALTIME_MODEL');
    key = value(env, 'REALTIME_API_KEY');
    if (protocol !== 'minicpm')
      voice = value(env, 'REALTIME_VOICE', protocol === 'qwen' ? 'Tina' : 'marin');
    try {
      const u = new URL(value(env, 'REALTIME_WS_URL'));
      const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
      if (
        !(u.protocol === 'wss:' || (local && u.protocol === 'ws:')) ||
        u.username ||
        u.password ||
        u.search ||
        u.hash
      )
        throw Error();
      base = u.href;
    } catch {
      bad('请填写 REALTIME_WS_URL，使用 wss:// 或本机 ws://，不带密钥或查询串。');
    }
  }
  const url = new URL(base);
  url.searchParams.set('model', model);
  if (protocol === 'minicpm') url.searchParams.set('mode', 'audio');
  const vad =
    protocol === 'qwen'
      ? choice(env, 'QWEN_VAD', ['server_vad', 'semantic_vad', 'semantic_vad_ec'], 'semantic_vad_ec')
      : undefined;
  return {
    ...settings,
    protocol,
    key,
    url: url.href,
    model,
    voice,
    vad,
    rate: protocol === 'openai' ? 24000 : 16000,
  };
}

// This is the only part of the realtime configuration sent to a browser.
export function realtimeStatus(env) {
  if (env.SPEECH_ACCELERATION === 'windows') {
    const mode = '全双工';
    try {
      return { label: realtimeRoute(env).label, mode, ready: true, windows: true };
    } catch (e) {
      return {
        label: '本机辅助',
        mode,
        ready: false,
        windows: true,
        reason: e instanceof SafeError ? e.message : '请检查本机语音配置。',
      };
    }
  }
  const provider = env.REALTIME_PROVIDER?.trim() || 'minicpm';
  const label = Object.hasOwn(labels, provider) ? labels[provider] : '未配置';
  const mode = ['pipeline', 'deepseek'].includes(provider) ? '分段语音' : '全双工';
  try {
    realtimeRoute(env);
    return { label, mode, ready: true };
  } catch (e) {
    return {
      label,
      mode,
      ready: false,
      reason: e instanceof SafeError ? e.message : '检查实时语音配置。',
    };
  }
}
