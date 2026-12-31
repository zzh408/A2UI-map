// Short, mono Ogg Opus recordings. Chrome supplies the OpusHead packet
// including codec delay. Keep 48 kHz throughout, including granule positions.
// https://www.rfc-editor.org/rfc/rfc7845 and RFC 3533 (page layout and CRC).
const ascii = (s) => new TextEncoder().encode(s);
function page(packets, seq, granule, flag) {
  const lengths = [];
  let size = 0;
  for (const packet of packets) {
    size += packet.length;
    let left = packet.length;
    while (left >= 255) {
      lengths.push(255);
      left -= 255;
    }
    lengths.push(left);
  }
  if (lengths.length > 255) throw Error('Ogg page too large');
  const bytes = new Uint8Array(27 + lengths.length + size);
  const view = new DataView(bytes.buffer);
  bytes.set(ascii('OggS'));
  bytes[5] = flag;
  view.setUint32(6, granule, true);
  view.setUint32(14, 1, true);
  view.setUint32(18, seq, true);
  bytes[26] = lengths.length;
  bytes.set(lengths, 27);
  let offset = 27 + lengths.length;
  for (const p of packets) {
    bytes.set(p, offset);
    offset += p.length;
  }
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 24;
    for (let i = 0; i < 8; i++) crc = (crc << 1) ^ (crc >>> 31 ? 0x04c11db7 : 0);
  }
  view.setUint32(22, crc, true);
  return bytes;
}
export async function oggOpus(samples) {
  let head, invalidDuration = false;
  const packets = [];
  const encoder = new AudioEncoder({
    output(chunk, meta) {
      if (meta.decoderConfig?.description) head = new Uint8Array(meta.decoderConfig.description);
      // Chrome 138 rounds some 20 ms packets to 19,999 or 20,001 µs.
      // Preserve every packet, and reject the entire stream on larger drift.
      if (!Number.isFinite(chunk.duration) || Math.abs(chunk.duration - 20000) > 1) invalidDuration = true;
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      packets.push(bytes);
    },
    error() {}, // flush() rejects, so the caller can retain PCM instead.
  });
  try {
    encoder.configure({
      codec: 'opus',
      sampleRate: 48000,
      numberOfChannels: 1,
      bitrate: 24000,
      opus: { frameDuration: 20000 },
    });
    const audio = new AudioData({
      format: 'f32',
      sampleRate: 48000,
      numberOfChannels: 1,
      numberOfFrames: samples.length,
      timestamp: 0,
      data: samples,
    });
    try {
      encoder.encode(audio);
    } finally {
      audio.close();
    }
    await encoder.flush();
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
  if (
    !head ||
    head.length !== 19 ||
    head[9] !== 1 ||
    new TextDecoder().decode(head.subarray(0, 8)) !== 'OpusHead'
  )
    throw Error('Unsupported Opus header');
  const total = samples.length + new DataView(head.buffer).getUint16(10, true);
  if (invalidDuration || total > packets.length * 960 || total <= (packets.length - 1) * 960)
    throw Error('Unexpected Opus duration');
  const tags = new Uint8Array(20);
  tags.set(ascii('OpusTags'));
  tags[8] = 4;
  tags.set(ascii('A2UI'), 12);
  const pages = [page([head], 0, 0, 2), page([tags], 1, 0, 0)];
  for (let i = 0; i < packets.length; i += 25) {
    const end = Math.min(packets.length, i + 25),
      last = end === packets.length;
    pages.push(page(packets.slice(i, end), pages.length, last ? total : end * 960, last ? 4 : 0));
  }
  return new Blob(pages, { type: 'audio/ogg' });
}
