export class SegmentWindow {
  constructor(capacity) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Invalid window capacity');
    this.capacity = capacity;
    this.segments = [];
    this.nextSequence = 0;
    this.discontinuitySequence = 0;
  }

  append(segment) {
    const item = { ...segment, sequence: this.nextSequence++ };
    this.segments.push(item);
    const removed = [];
    while (this.segments.length > this.capacity) {
      const oldest = this.segments.shift();
      if (oldest.discontinuity) this.discontinuitySequence++;
      removed.push(oldest);
    }
    return removed;
  }

  snapshot() {
    return {
      segments: this.segments.map(segment => ({ ...segment })),
      discontinuitySequence: this.discontinuitySequence,
    };
  }
}

export function renderMedia(window, { targetDuration, ended = false } = {}) {
  const { segments, discontinuitySequence } = window.snapshot();
  const target = Math.ceil(Math.max(targetDuration || 1, ...segments.map(segment => segment.duration)));
  const lines = [
    '#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${target}`,
    `#EXT-X-MEDIA-SEQUENCE:${segments[0]?.sequence ?? window.nextSequence}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuitySequence}`,
  ];
  let previousMap;
  for (const segment of segments) {
    if (segment.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
    if (segment.map && segment.map !== previousMap) lines.push(`#EXT-X-MAP:URI="${segment.map}"`);
    previousMap = segment.map;
    if (segment.programDateTime) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${segment.programDateTime}`);
    lines.push(`#EXTINF:${segment.duration.toFixed(6)},`, segment.uri);
  }
  if (ended) lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

const quoted = new Set(['URI', 'GROUP-ID', 'NAME', 'LANGUAGE', 'ASSOC-LANGUAGE', 'CODECS',
  'AUDIO', 'VIDEO', 'SUBTITLES', 'CHARACTERISTICS', 'CHANNELS', 'INSTREAM-ID']);

function formatAttributes(attrs) {
  return Object.entries(attrs).map(([name, value]) =>
    `${name}=${quoted.has(name) ? `"${value}"` : value}`).join(',');
}

export function renderMaster(master, resolveVariant, resolveRendition) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7'];
  for (const rendition of master.renditions) {
    const attrs = { ...rendition.attrs };
    if (rendition.uri) attrs.URI = resolveRendition(rendition.uri);
    lines.push(`#EXT-X-MEDIA:${formatAttributes(attrs)}`);
  }
  for (const variant of master.variants) {
    lines.push(`#EXT-X-STREAM-INF:${formatAttributes(variant.attrs)}`, resolveVariant(variant.uri));
  }
  return lines.join('\n') + '\n';
}
