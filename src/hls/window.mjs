export class SegmentWindow {
  constructor(capacity) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Invalid window capacity');
    this.capacity = capacity;
    this.segments = [];
    this.nextSequence = 0;
    this.discontinuitySequence = 0;
  }

  append(segment) {
    // A caller that aligns renditions on a shared timeline supplies the
    // sequence explicitly so synchronized segments share one number
    // across tracks; otherwise segments are numbered in arrival order.
    const sequence = Number.isSafeInteger(segment.sequence) && segment.sequence >= 0
      ? segment.sequence : this.nextSequence;
    const item = { ...segment, sequence };
    this.nextSequence = Math.max(this.nextSequence, sequence + 1);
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

export function renderMedia(window, { targetDuration, ended = false, start = null } = {}) {
  const { segments, discontinuitySequence } = window.snapshot();
  const target = Math.ceil(Math.max(targetDuration || 1, ...segments.map(segment => segment.duration)));
  const lines = [
    '#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${target}`,
    `#EXT-X-MEDIA-SEQUENCE:${segments[0]?.sequence ?? window.nextSequence}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuitySequence}`,
  ];
  const startValue = start ?? window.start;
  if (startValue) lines.push(`#EXT-X-START:${startValue}`);
  let previousMap;
  for (const segment of segments) {
    if (segment.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
    const mapUri = typeof segment.map === 'string' ? segment.map : segment.map?.uri;
    if (mapUri && mapUri !== previousMap) lines.push(`#EXT-X-MAP:URI="${mapUri}"`);
    previousMap = mapUri;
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
