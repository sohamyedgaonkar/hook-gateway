export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationSeconds: number;
}

/** Reads a PCM WAV header. Returns an error string for anything else; audio bytes are never decoded here. */
export function inspectWav(buf: Uint8Array): WavInfo | string {
  if (buf.length < 44) return "audio is too short to be a WAV file";
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (offset: number) => String.fromCharCode(buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return "audio must be a RIFF/WAVE file";
  let offset = 12;
  let format: { channels: number; sampleRate: number; bits: number; code: number } | null = null;
  while (offset + 8 <= buf.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > buf.length) return "malformed fmt chunk";
      format = { code: view.getUint16(body, true), channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
    } else if (id === "data") {
      if (!format) return "data chunk before fmt chunk";
      if (format.code !== 1) return "only PCM audio is supported";
      if (format.bits !== 16) return "only 16-bit audio is supported";
      if (format.channels < 1 || format.channels > 2 || format.sampleRate < 8000 || format.sampleRate > 48000) return "unsupported channel count or sample rate";
      // A streamed WAV may declare 0 or 0xFFFFFFFF; the real length is what was uploaded.
      const available = buf.length - body;
      const length = size === 0 || size === 0xffffffff || size > available ? available : size;
      const frames = length / (2 * format.channels);
      return { sampleRate: format.sampleRate, channels: format.channels, bitsPerSample: 16, durationSeconds: frames / format.sampleRate };
    }
    offset = body + size + (size % 2);
  }
  return "no audio data found";
}
