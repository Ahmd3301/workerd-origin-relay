import { createHash } from 'node:crypto';

// Minimal MPEG-TS inspection of one copied segment. The engine copies
// segments verbatim, so the only way to know what the manifest should
// say (duplicate audio renditions, real frame rate) is to look at the
// media itself instead of trusting the origin's labels: the field
// report proved an "eng" rendition carrying the Arabic audio
// (correlation 0.98-0.9999) and a 360p rendition at 25fps beside
// 50fps renditions, neither visible in the origin master.
// Returns null for non-TS input (CMAF/fMP4, subtitles): callers then
// keep the origin declaration, exactly as before.
const AUDIO_TYPES = new Set([0x03, 0x04, 0x0f, 0x11]);
const VIDEO_TYPES = new Set([0x1b, 0x24]);

function pesPayloads(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 188 || buffer[0] !== 0x47) return null;
  let pmtPid = null;
  const streamTypes = new Map();
  const payloads = new Map();
  for (let offset = 0; offset + 188 <= buffer.length; offset += 188) {
    if (buffer[offset] !== 0x47) return null;
    const pusi = (buffer[offset + 1] & 0x40) !== 0;
    const pid = ((buffer[offset + 1] & 0x1f) << 8) | buffer[offset + 2];
    const adaptation = (buffer[offset + 3] >> 4) & 0x3;
    let start = offset + 4;
    if (adaptation === 0) continue;
    if (adaptation === 2 || adaptation === 3) start += 1 + buffer[start];
    if (start >= offset + 188) continue;
    const payload = buffer.subarray(start, offset + 188);
    if (pid === 0 && pusi) {
      // PAT: pointer, table header (8), then 4-byte program entries.
      const table = payload.subarray(1 + payload[0]);
      const sectionLength = ((table[1] & 0x0f) << 8) | table[2];
      const end = Math.min(table.length, 3 + sectionLength - 4);
      for (let i = 8; i + 4 <= end; i += 4) {
        const program = (table[i] << 8) | table[i + 1];
        if (program !== 0) pmtPid = ((table[i + 2] & 0x1f) << 8) | table[i + 3];
      }
      continue;
    }
    if (pid === pmtPid && pusi) {
      const table = payload.subarray(1 + payload[0]);
      const sectionLength = ((table[1] & 0x0f) << 8) | table[2];
      const programInfoLength = ((table[10] & 0x0f) << 8) | table[11];
      let i = 12 + programInfoLength;
      const end = Math.min(table.length, 3 + sectionLength - 4);
      while (i + 5 <= end) {
        const type = table[i];
        const esPid = ((table[i + 1] & 0x1f) << 8) | table[i + 2];
        const esInfoLength = ((table[i + 3] & 0x0f) << 8) | table[i + 4];
        streamTypes.set(esPid, type);
        i += 5 + esInfoLength;
      }
      continue;
    }
    if (!streamTypes.has(pid)) continue;
    if (!payloads.has(pid)) payloads.set(pid, []);
    if (pusi && payload.length >= 9 &&
        payload[0] === 0 && payload[1] === 0 && payload[2] === 1) {
      // PES header: 9 fixed bytes + header-data length at byte 8.
      // Stripping it removes PTS/DTS, so two renditions carrying the
      // same audio at different timestamps fingerprint identically.
      payloads.get(pid).push(payload.subarray(9 + payload[8]));
    } else {
      payloads.get(pid).push(payload);
    }
  }
  const byKind = { audio: [], video: [] };
  for (const [pid, chunks] of payloads) {
    const type = streamTypes.get(pid);
    const data = Buffer.concat(chunks);
    if (AUDIO_TYPES.has(type)) byKind.audio.push(data);
    else if (VIDEO_TYPES.has(type)) byKind.video.push(data);
  }
  return byKind;
}

// Hash the AAC frames themselves (ADTS headers included: profile,
// sample rate and channel config are part of the identity), ignoring
// TS/PES framing and timestamps. Non-ADTS audio hashes its raw PES
// payload, which is still timestamp-free after the strip above.
export function audioFingerprint(data) {
  if (!data?.length) return null;
  const hash = createHash('sha256');
  let frames = 0;
  for (let i = 0; i + 7 <= data.length;) {
    if (data[i] !== 0xff || (data[i + 1] & 0xf6) !== 0xf0) { i++; continue; }
    const frameLength = ((data[i + 3] & 0x03) << 11) |
      (data[i + 4] << 3) | ((data[i + 5] >> 5) & 0x07);
    if (frameLength < 7 || i + frameLength > data.length) break;
    hash.update(data.subarray(i, i + frameLength));
    frames++;
    i += frameLength;
  }
  if (!frames) hash.update(data);
  return hash.digest('hex').slice(0, 16);
}

function firstMbInSlice(nal) {
  // Exp-Golomb ue(v) after the 1-byte NAL header, skipping emulation
  // prevention bytes (00 00 03 -> 00 00).
  let zeros = 0;
  for (let i = 1; i < Math.min(nal.length, 8); i++) {
    const byte = nal[i];
    if (byte === 0) { zeros += 8; continue; }
    let bit = 7;
    while (bit >= 0 && !(byte & (1 << bit))) { zeros++; bit--; }
    return zeros === 0;
  }
  return false;
}

// Count pictures in an Annex-B H.264 stream: AUD NALs when present,
// else slice NALs starting a picture (first_mb_in_slice == 0).
export function countVideoFrames(data) {
  if (!data?.length) return 0;
  let aud = 0;
  let slices = 0;
  for (let i = 0; i + 4 < data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    let header = -1;
    if (data[i + 2] === 1) header = i + 3;
    else if (data[i + 2] === 0 && data[i + 3] === 1) header = i + 4;
    if (header < 0 || header >= data.length) continue;
    const type = data[header] & 0x1f;
    if (type === 9) aud++;
    else if ((type === 1 || type === 5) &&
        firstMbInSlice(data.subarray(header, header + 8))) slices++;
    i = header;
  }
  return aud || slices;
}

export function inspectSegment(buffer) {
  const byKind = pesPayloads(buffer);
  if (!byKind) return null;
  const audio = byKind.audio.sort((a, b) => b.length - a.length)[0];
  const video = byKind.video.sort((a, b) => b.length - a.length)[0];
  const result = {};
  if (audio) result.audioFingerprint = audioFingerprint(audio);
  if (video) result.videoFrames = countVideoFrames(video);
  return Object.keys(result).length ? result : null;
}
