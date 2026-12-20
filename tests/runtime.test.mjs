import test from 'node:test';
import assert from 'node:assert/strict';
import { createR2Session } from '../src/runtime/r2-session.mjs';

test('R2 runtime requires storage settings', () => {
  assert.throws(() => createR2Session({}), /required/);
});

test('R2 runtime creates a unique public session URL', () => {
  const options = { accountId: 'example', bucket: 'test', publicBase: 'https://cdn.example.test',
    client: { async send() {} } };
  const a = createR2Session(options);
  const b = createR2Session(options);
  assert.match(a.masterUrl, /^https:\/\/cdn\.example\.test\/hls-test\//);
  assert.notEqual(a.masterUrl, b.masterUrl);
  a.close();
  b.close();
});
