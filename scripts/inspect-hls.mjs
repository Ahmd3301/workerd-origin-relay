import { parseMaster, parseMedia } from '../src/hls/playlist.mjs';

const source = process.argv[2];
const capacity = Number(process.argv[3] ?? 7);
if (!source || !Number.isSafeInteger(capacity) || capacity < 1) {
  console.error('Usage: node scripts/inspect-hls.mjs <playlist-url> [segment-count]');
  process.exit(1);
}

async function read(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Playlist returned HTTP ${response.status}`);
  return response.text();
}

try {
  const text = await read(source);
  let tracks;
  if (text.includes('#EXT-X-STREAM-INF:')) {
    const master = parseMaster(text, source);
    tracks = [
      ...master.variants.map(v => ({ type: 'video', resolution: v.attrs.RESOLUTION, uri: v.uri })),
      ...master.renditions.filter(r => r.uri).map(r => ({ type: r.attrs.TYPE, name: r.attrs.NAME, uri: r.uri })),
    ];
  } else tracks = [{ type: 'media', uri: source }];

  for (const [index, track] of tracks.entries()) {
    try {
      const media = parseMedia(await read(track.uri), track.uri);
      const last = media.segments.slice(-capacity);
      console.log(JSON.stringify({
        track: index, type: track.type, resolution: track.resolution, name: track.name,
        sourceSegments: media.segments.length, targetDuration: media.targetDuration,
        windowSegments: last.length, windowDurations: last.map(s => s.duration),
        windowSeconds: Number(last.reduce((sum, s) => sum + s.duration, 0).toFixed(3)),
        live: !media.ended,
      }));
    } catch (error) {
      console.error(JSON.stringify({ track: index, error: error.message }));
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
