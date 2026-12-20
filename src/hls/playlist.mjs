export function parseAttributes(input) {
  const result = {};
  const pattern = /(?:^|,)\s*([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  for (const match of input.matchAll(pattern)) {
    const value = match[2].trim();
    result[match[1]] = value.startsWith('"') ? value.slice(1, -1) : value;
  }
  return result;
}

function linesOf(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('Expected an HLS playlist');
  return lines;
}

export function parseMaster(text, baseUrl) {
  const lines = linesOf(text);
  const variants = [];
  const renditions = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice(18));
      const uri = lines[++i];
      if (!uri || uri.startsWith('#')) throw new Error('Missing variant URI');
      variants.push({ attrs, uri: new URL(uri, baseUrl).href });
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice(13));
      renditions.push({ attrs, uri: attrs.URI ? new URL(attrs.URI, baseUrl).href : null });
    }
  }
  if (!variants.length) throw new Error('No HLS variants found');
  return { variants, renditions };
}

// Some origins carry no EXT-X-PROGRAM-DATE-TIME and instead embed the
// segment start time in the segment name (for example a Windows FILETIME
// in 100ns units, increasing by exactly one segment duration per segment,
// with audio offset from video by the true sub-segment skew). Recovering
// that timestamp gives every rendition a common timeline to align on.
export function segmentStartTime(uri, programDateTime) {
  if (programDateTime) {
    const parsed = Date.parse(programDateTime);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  const name = new URL(uri).pathname.split('/').at(-1) ?? '';
  const runs = name.match(/\d{10,}/g);
  if (!runs) return null;
  const digits = runs.sort((a, b) => b.length - a.length)[0];
  const value = Number(digits);
  if (!Number.isFinite(value)) return null;
  // Scale by magnitude: 10 digits = seconds, 13 = ms, 16 = us,
  // 17-18 = 100ns (FILETIME), 19 = ns.
  const scale = digits.length <= 11 ? 1
    : digits.length <= 14 ? 1e3
    : digits.length <= 16 ? 1e6
    : digits.length <= 18 ? 1e7
    : 1e9;
  return value / scale;
}

export function parseMedia(text, baseUrl) {
  const lines = linesOf(text);
  let sequence = 0, discontinuitySequence = 0, targetDuration = 0, start = null;
  let duration = null, discontinuity = false, map = null, programDateTime = null, ended = false;
  const segments = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) sequence = Number(line.slice(22));
    else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) discontinuitySequence = Number(line.slice(30));
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) targetDuration = Number(line.slice(22));
    else if (line.startsWith('#EXTINF:')) duration = Number(line.slice(8).split(',')[0]);
    else if (line === '#EXT-X-DISCONTINUITY') discontinuity = true;
    else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) programDateTime = line.slice(25);
    else if (line.startsWith('#EXT-X-START:')) start = line.slice(13);
    else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice(11));
      if (!attrs.URI || attrs.BYTERANGE) throw new Error('Unsupported initialization map');
      map = new URL(attrs.URI, baseUrl).href;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      if (parseAttributes(line.slice(11)).METHOD !== 'NONE') throw new Error('Encrypted HLS is unsupported');
    } else if (line.startsWith('#EXT-X-BYTERANGE:') || line.startsWith('#EXT-X-SKIP:') || line.startsWith('#EXT-X-PART:')) {
      throw new Error('Byte ranges and low-latency HLS are unsupported');
    } else if (line === '#EXT-X-ENDLIST') ended = true;
    else if (!line.startsWith('#')) {
      if (!Number.isFinite(duration) || duration <= 0) throw new Error('Invalid segment duration');
      const uri = new URL(line, baseUrl).href;
      segments.push({ sequence: sequence + segments.length, duration, uri,
        discontinuity, map, programDateTime,
        startTime: segmentStartTime(uri, programDateTime) });
      duration = null;
      discontinuity = false;
      programDateTime = null;
    }
  }
  if (!Number.isSafeInteger(sequence) || sequence < 0 || !Number.isSafeInteger(discontinuitySequence) || discontinuitySequence < 0 || !Number.isFinite(targetDuration) || targetDuration <= 0) {
    throw new Error('Invalid media playlist metadata');
  }
  return { segments, targetDuration, discontinuitySequence, ended, start };
}
