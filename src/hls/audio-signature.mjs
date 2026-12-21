import { spawn } from 'node:child_process';

// Perceptual duplicate-audio detection. The field report proved an
// origin can announce ara/eng renditions carrying the same audio
// re-encoded: decoded correlation 0.98-0.9999 while every AAC frame
// byte differs, so an exact fingerprint (inspect.mjs) cannot see it,
// and CBR frame lengths are uncorrelated too (measured -0.03..0.07
// on the live source). The only reliable signal is the decoded
// energy envelope. ffmpeg ships on the GitHub ubuntu runner; when it
// is absent or fails, callers keep every rendition (safe fallback).
export function envelopeCorrelation(a, b, maxLag = 100) {
  if (!a?.length || !b?.length) return 0;
  let best = 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const x = lag >= 0 ? a.slice(lag) : a;
    const y = lag >= 0 ? b : b.slice(-lag);
    const n = Math.min(x.length, y.length);
    if (n < 100) continue;
    let mx = 0, my = 0;
    for (let i = 0; i < n; i++) { mx += x[i]; my += y[i]; }
    mx /= n; my /= n;
    let cov = 0, vx = 0, vy = 0;
    for (let i = 0; i < n; i++) {
      const dx = x[i] - mx, dy = y[i] - my;
      cov += dx * dy; vx += dx * dx; vy += dy * dy;
    }
    if (vx > 0 && vy > 0) best = Math.max(best, cov / Math.sqrt(vx * vy));
  }
  return best;
}

export function decodeEnvelope(buffer, { timeoutMs = 5000 } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn('ffmpeg', ['-v', 'error', '-i', 'pipe:0',
        '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1'],
        { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { return resolve(null); }
    const chunks = [];
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, timeoutMs);
    child.stdout.on('data', c => chunks.push(c));
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) return resolve(null);
      const raw = Buffer.concat(chunks);
      const samples = new Float32Array(raw.buffer, raw.byteOffset,
        Math.floor(raw.length / 4));
      const frame = 80; // 10ms at 8kHz
      const env = [];
      for (let i = 0; i + frame <= samples.length; i += frame) {
        let sum = 0;
        for (let j = 0; j < frame; j++) sum += samples[i + j] ** 2;
        env.push(Math.sqrt(sum / frame));
      }
      resolve(env.length >= 100 ? env : null);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(buffer);
  });
}

// Two renditions are the same audio when at least two independent
// segment pairs correlate above 0.9. Measured separation on the
// live source: re-encoded duplicate 0.999, distinct commentary over
// shared stadium ambience 0.15. Anything undecidable keeps both.
export async function sameAudio(samplesA, samplesB) {
  let compared = 0, matched = 0;
  for (const [seq, bufA] of samplesA) {
    const bufB = samplesB.get(seq);
    if (!bufB) continue;
    const [envA, envB] = await Promise.all([
      decodeEnvelope(bufA), decodeEnvelope(bufB)]);
    if (!envA || !envB) continue;
    compared++;
    if (envelopeCorrelation(envA, envB) > 0.9) matched++;
    if (compared >= 2) break;
  }
  return compared >= 2 && matched === compared;
}
