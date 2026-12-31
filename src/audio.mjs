import { oggOpus } from './opus.mjs';
// WAV container shared by the browser (manual mode) and server (continuous ASR).
export function pcmWav(bytes, rate = 16000) {
  const out = new Uint8Array(44 + bytes.byteLength);
  const dv = new DataView(out.buffer);
  const ascii = (offset, s) => {
    for (let i = 0; i < s.length; i++) out[offset + i] = s.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  dv.setUint32(4, out.length - 8, true);
  ascii(8, 'WAVEfmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  ascii(36, 'data');
  dv.setUint32(40, bytes.byteLength, true);
  out.set(bytes, 44);
  return out;
}
export async function convertRecording(blob, opus = false) {
  const compress = opus && typeof AudioEncoder !== 'undefined' && blob.size < 500000;
  const rate = compress ? 48000 : 16000;
  const decoder = new OfflineAudioContext(1, 1, rate);
  const sound = await decoder.decodeAudioData(await blob.arrayBuffer());
  const samples = sound.getChannelData(0);
  // After explicit stop only. Preserve the original recording for playback.
  const audible = (x) => Math.abs(x) >= 0.002;
  const first = samples.findIndex(audible);
  const margin = rate * 0.15;
  const channel =
    first < 0
      ? samples
      : samples.subarray(Math.max(0, first - margin), samples.findLastIndex(audible) + margin + 1);
  if (compress) {
    try {
      return await oggOpus(channel);
    } catch {
      return convertRecording(blob, false);
    }
  }
  const bytes = new Uint8Array(channel.length * 2),
    view = new DataView(bytes.buffer);
  for (let i = 0; i < channel.length; i++)
    view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, channel[i])) * 32767), true);
  return new Blob([pcmWav(bytes)], { type: 'audio/wav' });
}
