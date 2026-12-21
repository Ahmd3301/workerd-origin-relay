import { performance } from 'node:perf_hooks';
import { PlaylistSession } from '../src/relay/session.mjs';

// Synthetic, in-memory workload. It does not measure network or R2 throughput.
const cycles = Number(process.argv[2] || 100);
if (!Number.isSafeInteger(cycles) || cycles < 1 || cycles > 100000) throw new Error('Invalid cycle count');
let copies = 0, publications = 0, removals = 0;
const storage = {
  publicUrl(key) { return 'https://cdn.example.test/' + key; },
  async copy(source, key) { copies++; return this.publicUrl(key); },
  async publish() { publications++; },
  async remove() { removals++; },
};
const sessions = Array.from({ length: 4 }, (_, i) =>
  new PlaylistSession({ baseKey: 'bench-' + i, capacity: 8, storage }));
const tracks = sessions.map((session, i) => session.discover(
  '#EXTM3U\n' + Array.from({ length: 5 }, (_, j) =>
    `#EXT-X-STREAM-INF:BANDWIDTH=${1000 + j}\ntrack-${j}.m3u8`).join('\n'),
  `https://source.example.test/${i}/master.m3u8`));
const cpuStart = process.cpuUsage();
const start = performance.now();
for (let n = 0; n < cycles; n++) {
  await Promise.all(sessions.flatMap((session, i) => tracks[i].map((url, j) =>
    session.updateTrack(url, `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${n}\n#EXTINF:3.84,\nsegment-${n}.ts`))));
}
const cpu = process.cpuUsage(cpuStart);
console.log(JSON.stringify({
  workload: 'synthetic in-memory', sessions: 4, tracksPerSession: 5, cycles,
  elapsedMs: Math.round(performance.now() - start), cpuMs: Math.round((cpu.user + cpu.system) / 1000),
  rssMiB: Math.round(process.memoryUsage().rss / 1048576), copies, publications, removals,
}, null, 2));
