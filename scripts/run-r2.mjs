import { createR2Session } from '../src/runtime/r2-session.mjs';

const source = process.argv[2];
const capacity = Number(process.argv[3] ?? 7);
const seconds = Number(process.argv[4] ?? 900);
if (!source || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 900) {
  console.error('Usage: node scripts/run-r2.mjs <playlist-url> [segments] [seconds: 1-900]');
  process.exit(1);
}

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), seconds * 1000);
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
let runtime;
let announced = false;
try {
  runtime = createR2Session({
    accountId: process.env.R2_ACCOUNT_ID,
    bucket: process.env.R2_BUCKET,
    publicBase: process.env.R2_PUBLIC_BASE,
    capacity,
    signal: controller.signal,
  });
  await runtime.run(source, {
    onCycle() {
      if (runtime.session.masterPublished && !announced) {
        announced = true;
        console.log('Master:', runtime.masterUrl);
      }
    },
    onError({ failures }) { console.error('Track update failed; attempt', failures); },
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  // Delete the session's R2 prefix (master, playlists, segments) so a
  // finished manual run leaves nothing behind.
  const cleanup = await runtime?.close();
  if (cleanup?.deleted) console.log(`Removed ${cleanup.deleted} R2 object(s)`);
  if (cleanup?.failed || cleanup?.timedOut) {
    console.error('R2 cleanup incomplete:', JSON.stringify(cleanup));
  }
}
