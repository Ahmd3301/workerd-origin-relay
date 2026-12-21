// Runner/session usage monitor (purely additive, in-memory only).
//
// Samples /proc every 5s and keeps plain integer counters for the relay,
// the HLS engine's upstream fetches, and R2 operations. Nothing here may
// throw into, block, or slow the data path: every hook and sample is
// wrapped, the interval is unref'd, and after repeated sampler failures
// the sampler disables itself silently. Set USAGE_ENABLED=0 to disable.
import { readFile as fsReadFile, readdir as fsReaddir } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';

const CLK_TCK = 100; // Linux USER_HZ on the runner images we target.
const SECTOR = 512;

export class RingBuffer {
  constructor(capacity) { this.capacity = capacity; this.items = []; }
  push(item) {
    this.items.push(item);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
  }
  get length() { return this.items.length; }
  toArray() { return this.items.slice(); }
}

// --- /proc parsers (pure, fixture-tested; missing data -> null) ---

export function parseProcStat(text) {
  const line = String(text || '').split('\n').find(l => l.startsWith('cpu '));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1).map(Number);
  if (fields.length < 5 || fields.some(Number.isNaN)) return null;
  const total = fields.reduce((a, b) => a + b, 0);
  const idle = fields[3] + (fields[4] || 0); // idle + iowait
  return { total, idle };
}

export function parseMeminfo(text) {
  const get = name => {
    const m = String(text || '').match(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm'));
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = get('MemTotal');
  const available = get('MemAvailable') ?? get('MemFree');
  if (total === null) return null;
  return { totalBytes: total, usedBytes: available === null ? null : total - available };
}

// Default-route interface from /proc/net/route (destination 00000000,
// lowest metric wins). Summing every non-lo interface double-counted
// traffic on runners where two interfaces (e.g. eth0 + a veth/docker
// bridge) carry the same packets: the field report showed net totals
// 2.08x the bytes the engine+relay actually moved. Count ONE
// interface: the default route's, else the busiest non-lo one.
export function parseDefaultRouteIface(text) {
  let best = null;
  for (const line of String(text || '').split('\n').slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 8 || f[1] !== '00000000') continue;
    const metric = Number(f[6]);
    if (Number.isNaN(metric)) continue;
    if (!best || metric < best.metric) best = { iface: f[0], metric };
  }
  return best?.iface ?? null;
}

export function parseNetDev(text, preferredIface = null) {
  let best = null;
  for (const line of String(text || '').split('\n').slice(2)) {
    const m = line.match(/^\s*([^:]+):\s*(.*)$/);
    if (!m || m[1].trim() === 'lo') continue;
    const fields = m[2].trim().split(/\s+/).map(Number);
    if (fields.length < 9 || Number.isNaN(fields[0]) || Number.isNaN(fields[8])) continue;
    const entry = { iface: m[1].trim(), rxBytes: fields[0], txBytes: fields[8] };
    if (preferredIface && entry.iface === preferredIface) return entry;
    if (!best || entry.rxBytes + entry.txBytes > best.rxBytes + best.txBytes) best = entry;
  }
  return best;
}

const WHOLE_DISK = /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;
export function parseDiskstats(text) {
  let read = 0, write = 0, seen = false;
  for (const line of String(text || '').split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || !WHOLE_DISK.test(f[2])) continue;
    const sectorsRead = Number(f[5]), sectorsWritten = Number(f[9]);
    if (Number.isNaN(sectorsRead) || Number.isNaN(sectorsWritten)) continue;
    read += sectorsRead * SECTOR; write += sectorsWritten * SECTOR; seen = true;
  }
  return seen ? { readBytes: read, writeBytes: write } : null;
}

// /proc/<pid>/stat: comm may contain spaces/parens, so split after last ')'.
export function parsePidStat(text) {
  const s = String(text || '');
  const close = s.lastIndexOf(')');
  if (close < 0) return null;
  const f = s.slice(close + 2).trim().split(/\s+/);
  // f[0] is field 3 (state); utime=field14 -> f[11], stime=field15 -> f[12],
  // rss (pages) = field24 -> f[21].
  const utime = Number(f[11]), stime = Number(f[12]), rssPages = Number(f[21]);
  if ([utime, stime, rssPages].some(Number.isNaN)) return null;
  return { cpuTicks: utime + stime, rssBytes: rssPages * 4096 };
}

// R2 operation classification (per R2 pricing docs).
const R2_CLASS_A = new Set(['PutObject', 'CopyObject', 'ListObjects', 'ListObjectsV2',
  'CreateMultipartUpload', 'CompleteMultipartUpload', 'AbortMultipartUpload',
  'UploadPart', 'UploadPartCopy', 'ListMultipartUploads', 'ListParts']);
const R2_CLASS_B = new Set(['GetObject', 'HeadObject']);
const R2_FREE = new Set(['DeleteObject', 'DeleteObjects']);
export function classifyR2(op) {
  if (R2_CLASS_A.has(op)) return 'classA';
  if (R2_CLASS_B.has(op)) return 'classB';
  if (R2_FREE.has(op)) return 'free';
  return 'other';
}

const METRICS = ['cpuPct', 'memUsedMB', 'netRxBps', 'netTxBps', 'diskReadBps', 'diskWriteBps'];
const round = (v, d = 2) => v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d;

export function createUsage({
  enabled = true,
  env = process.env,
  intervalMs = 5000,
  now = () => Date.now(),
  readFile = path => fsReadFile(path, 'utf8'),
  readdir = path => fsReaddir(path),
  pid = process.pid,
} = {}) {
  const startedAtMs = now();
  const counters = {
    relay: { requests: 0, errors: 0, bytes: 0 },
    engine: { playlists: 0, segments: 0, bytes: 0, errors: 0 },
    r2: { classA: 0, classB: 0, free: 0, other: 0, logical: 0, attempts: 0, byOp: {},
      byKind: { segment: 0, playlist: 0, master: 0, delete: 0, list: 0, other: 0 } },
  };
  const recent = new RingBuffer(120);   // 10 min at 5s
  const session = new RingBuffer(360);  // 6 h at 60s
  const peak = {}, sums = {}, counts = {};
  for (const m of METRICS) { peak[m] = null; sums[m] = 0; counts[m] = 0; }
  let prev = null;          // previous raw sample for deltas
  let baseline = null;      // first raw cumulative counters (net/disk totals)
  let current = null;       // latest computed sample
  let cloudflaredPid = null;
  let sampleCount = 0;
  let failures = 0;
  let timer = null;
  let sampling = false;
  let lastSessionPushMs = 0;

  const guard = fn => { try { if (enabled) fn(); } catch { /* never throw into data path */ } };
  // Carries the logical R2 kind (segment/playlist/master/delete/list)
  // across the SDK retry loop so every real attempt is attributed to
  // exactly one kind, even under concurrent sends.
  const r2KindStore = new AsyncLocalStorage();

  async function readProc(pidToRead) {
    try {
      const parsed = parsePidStat(await readFile(`/proc/${pidToRead}/stat`));
      return parsed;
    } catch { return null; }
  }

  async function findCloudflared(pids) {
    for (const p of pids) {
      if (Number(p) === pid) continue;
      try {
        const comm = String(await readFile(`/proc/${p}/comm`)).trim();
        if (comm === 'cloudflared') return Number(p);
      } catch { /* process vanished; skip */ }
    }
    return null;
  }

  async function sample() {
    if (!enabled || sampling) return null;
    sampling = true;
    try {
      const t = now();
      const read = async path => { try { return await readFile(path); } catch { return null; } };
      const [statText, memText, netText, routeText, diskText, procEntries] = await Promise.all([
        read('/proc/stat'), read('/proc/meminfo'), read('/proc/net/dev'),
        read('/proc/net/route'),
        read('/proc/diskstats'), readdir('/proc').catch(() => null),
      ]);
      const pids = (procEntries || []).filter(e => /^\d+$/.test(e));
      // Re-check cloudflared occasionally, or whenever it is unknown/gone.
      if (cloudflaredPid === null || sampleCount % 12 === 0) {
        const found = await findCloudflared(pids);
        if (found !== null) cloudflaredPid = found;
        else if (sampleCount % 12 === 0) cloudflaredPid = null;
      }
      const [nodeProc, cfProc] = await Promise.all([
        readProc(pid),
        cloudflaredPid === null ? null : readProc(cloudflaredPid),
      ]);
      if (cloudflaredPid !== null && cfProc === null) cloudflaredPid = null;

      const cpu = statText ? parseProcStat(statText) : null;
      const mem = memText ? parseMeminfo(memText) : null;
      const net = netText ? parseNetDev(netText, routeText ? parseDefaultRouteIface(routeText) : null) : null;
      const disk = diskText ? parseDiskstats(diskText) : null;
      if (!cpu && !mem && !net && !disk && !procEntries) throw new Error('no /proc data');

      const raw = { t, cpu, mem, net, disk, nodeProc, cfProc, procCount: procEntries ? pids.length : null };
      if (!baseline) baseline = raw;
      const dt = prev ? (t - prev.t) / 1000 : 0;
      const rate = (cur, before) => (dt > 0 && cur !== null && cur !== undefined && before !== null && before !== undefined)
        ? Math.max(0, cur - before) / dt : null;
      let cpuPct = null;
      if (dt > 0 && cpu && prev.cpu) {
        const totalDelta = cpu.total - prev.cpu.total;
        const idleDelta = cpu.idle - prev.cpu.idle;
        if (totalDelta > 0) cpuPct = Math.min(100, Math.max(0, (1 - idleDelta / totalDelta) * 100));
      }
      const procView = (cur, before) => cur ? {
        cpuPct: dt > 0 && before ? round(Math.max(0, (cur.cpuTicks - before.cpuTicks) / CLK_TCK / dt * 100)) : null,
        rssMB: round(cur.rssBytes / 1048576),
      } : { cpuPct: null, rssMB: null };

      current = {
        t,
        cpuPct: round(cpuPct),
        memUsedMB: mem?.usedBytes != null ? round(mem.usedBytes / 1048576) : null,
        memTotalMB: mem ? round(mem.totalBytes / 1048576) : null,
        netRxBps: round(rate(net?.rxBytes, prev?.net?.rxBytes), 0),
        netTxBps: round(rate(net?.txBytes, prev?.net?.txBytes), 0),
        diskReadBps: round(rate(disk?.readBytes, prev?.disk?.readBytes), 0),
        diskWriteBps: round(rate(disk?.writeBytes, prev?.disk?.writeBytes), 0),
        procCount: raw.procCount,
        node: procView(nodeProc, prev?.nodeProc),
        cloudflared: procView(cfProc, prev?.cfProc),
        totals: {
          netRxBytes: net && baseline.net ? Math.max(0, net.rxBytes - baseline.net.rxBytes) : null,
          netTxBytes: net && baseline.net ? Math.max(0, net.txBytes - baseline.net.txBytes) : null,
          diskReadBytes: disk && baseline.disk ? Math.max(0, disk.readBytes - baseline.disk.readBytes) : null,
          diskWriteBytes: disk && baseline.disk ? Math.max(0, disk.writeBytes - baseline.disk.writeBytes) : null,
        },
      };
      for (const m of METRICS) {
        const v = current[m];
        if (v !== null && v !== undefined) {
          if (peak[m] === null || v > peak[m]) peak[m] = v;
          sums[m] += v; counts[m] += 1;
        }
      }
      const point = { t, cpuPct: current.cpuPct, memUsedMB: current.memUsedMB,
        netRxBps: current.netRxBps, netTxBps: current.netTxBps,
        diskReadBps: current.diskReadBps, diskWriteBps: current.diskWriteBps };
      recent.push(point);
      if (t - lastSessionPushMs >= 60000 || session.length === 0) {
        session.push(point);
        lastSessionPushMs = t;
      }
      prev = raw;
      sampleCount += 1;
      failures = 0;
      return current;
    } catch {
      failures += 1;
      if (failures >= 5) stop(); // repeated failure: disable silently
      return null;
    } finally {
      sampling = false;
    }
  }

  function start() {
    if (!enabled || timer) return;
    void sample();
    timer = setInterval(() => { void sample(); }, intervalMs);
    timer.unref?.();
  }
  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function snapshot({ history = false } = {}) {
    const c = current;
    const avg = {};
    for (const m of METRICS) avg[m] = counts[m] ? round(sums[m] / counts[m]) : null;
    const out = {
      v: 1,
      runId: env?.GITHUB_RUN_ID || null,
      startedAt: new Date(startedAtMs).toISOString(),
      uptimeSec: Math.max(0, Math.round((now() - startedAtMs) / 1000)),
      now: c ? {
        cpuPct: c.cpuPct, memUsedMB: c.memUsedMB, memTotalMB: c.memTotalMB,
        netRxBps: c.netRxBps, netTxBps: c.netTxBps,
        diskReadBps: c.diskReadBps, diskWriteBps: c.diskWriteBps,
        procCount: c.procCount,
      } : { cpuPct: null, memUsedMB: null, memTotalMB: null, netRxBps: null,
        netTxBps: null, diskReadBps: null, diskWriteBps: null, procCount: null },
      procs: {
        node: c?.node ?? { cpuPct: null, rssMB: null },
        cloudflared: c?.cloudflared ?? { cpuPct: null, rssMB: null },
      },
      totals: c?.totals ?? { netRxBytes: null, netTxBytes: null, diskReadBytes: null, diskWriteBytes: null },
      peak: { ...peak },
      avg,
      counters: {
        relay: { ...counters.relay },
        engine: { ...counters.engine },
        r2: {
          classA: counters.r2.classA, classB: counters.r2.classB,
          free: counters.r2.free, other: counters.r2.other,
          retries: Math.max(0, counters.r2.attempts - counters.r2.logical),
          byOp: { ...counters.r2.byOp },
          byKind: { ...counters.r2.byKind },
        },
      },
    };
    if (history) {
      const downsample = points => {
        if (points.length <= 360) return points;
        const step = Math.ceil(points.length / 360);
        return points.filter((_, i) => i % step === 0).slice(0, 360);
      };
      out.history = { recent: downsample(recent.toArray()), session: downsample(session.toArray()) };
    }
    return out;
  }

  return {
    enabled,
    counters,
    start, stop, sample, snapshot,
    // Thin one-line hooks; all no-ops when disabled, never throw.
    relayRequest() { guard(() => { counters.relay.requests += 1; }); },
    relayError() { guard(() => { counters.relay.errors += 1; }); },
    relayBytes(n) { guard(() => { if (n > 0) counters.relay.bytes += n; }); },
    engineFetch(kind, bytes = 0) {
      guard(() => {
        if (kind === 'playlist') counters.engine.playlists += 1;
        else counters.engine.segments += 1;
        if (bytes > 0) counters.engine.bytes += bytes;
      });
    },
    engineError() { guard(() => { counters.engine.errors += 1; }); },
    // One logical R2 operation (before SDK retries).
    r2Logical() { guard(() => { counters.r2.logical += 1; }); },
    // Run fn with the logical kind attached, so SDK-retry attempts
    // counted by middleware inherit it. No-op wrapper when disabled.
    withR2Kind(kind, fn) {
      if (!enabled) return fn();
      return r2KindStore.run(kind || 'other', fn);
    },
    currentR2Kind() { try { return r2KindStore.getStore() ?? null; } catch { return null; } },
    // One real HTTP attempt (after the SDK retry layer).
    r2Attempt(op, kind = null) {
      guard(() => {
        counters.r2.attempts += 1;
        counters.r2[classifyR2(op)] += 1;
        counters.r2.byOp[op] = (counters.r2.byOp[op] || 0) + 1;
        const k = kind && kind in counters.r2.byKind ? kind : 'other';
        counters.r2.byKind[k] += 1;
      });
    },
    // Buffer sizes, for the overhead report/tests.
    _buffers: { recent, session },
  };
}

export function createUsageFromEnv(env = process.env, options = {}) {
  return createUsage({ enabled: env?.USAGE_ENABLED !== '0', env, ...options });
}
