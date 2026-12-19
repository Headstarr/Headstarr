import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createRelay, drained, statusAccess } from '../src/relay.js';
import { hasRange } from '../src/planner.js';

const PIECE = 256 * 1024;
const SIZE = 3 * 1024 * 1024 + 12345;

// Simulates a pre-allocated file (zeros) that gets filled piece by piece, in order.
async function fakeDownload() {
  const dir = await mkdtemp(join(tmpdir(), 'headstart-test-'));
  const path = join(dir, 'movie.mkv');
  await writeFile(path, Buffer.alloc(SIZE)); // pre-allocated, all zeros
  const real = Buffer.alloc(SIZE);
  for (let i = 0; i < SIZE; i++) real[i] = (i * 31 + 7) & 0xff;
  const pieces = Math.ceil(SIZE / PIECE);
  const states = new Array(pieces).fill(0);
  const fh = await open(path, 'r+');
  async function arrive(p) {
    const start = p * PIECE, end = Math.min(SIZE, start + PIECE);
    await fh.write(real, start, end - start, start);
    states[p] = 2;
  }
  return { dir, path, real, states, pieces, arrive, close: () => fh.close() };
}

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

test('relay waits for missing pieces and never serves unwritten zeros', async () => {
  const d = await fakeDownload();
  for (let p = 0; p < 4; p++) await d.arrive(p); // first 1 MiB present
  await d.arrive(d.pieces - 1); // last piece first (index)
  const file = { offset: 0, size: SIZE };
  const entry = {
    name: 'movie.mkv', size: SIZE,
    path: async () => d.path,
    waitFor: async (start, len, signal) => {
      while (!hasRange(file, PIECE, d.states, start, len)) {
        if (signal.aborted) throw new Error('aborted');
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
  const server = createRelay({ lookup: async (t) => (t === 'a'.repeat(24) ? entry : null) });
  const port = await listen(server);

  // Keep "downloading" in the background while the client reads.
  let next = 4;
  const timer = setInterval(() => { if (next < d.pieces - 1) d.arrive(next++); }, 15);

  const res = await fetch(`http://127.0.0.1:${port}/s/${'a'.repeat(24)}/movie.mkv`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), String(SIZE));
  const body = Buffer.from(await res.arrayBuffer());
  assert.equal(body.length, SIZE);
  assert.ok(body.equals(d.real), 'served bytes must equal the real data, not zeros');

  // Range request for the tail.
  const r2 = await fetch(`http://127.0.0.1:${port}/s/${'a'.repeat(24)}/movie.mkv`, { headers: { Range: 'bytes=-1000' } });
  assert.equal(r2.status, 206);
  assert.ok(Buffer.from(await r2.arrayBuffer()).equals(d.real.subarray(SIZE - 1000)));

  // Unknown token.
  assert.equal((await fetch(`http://127.0.0.1:${port}/s/${'b'.repeat(24)}`)).status, 404);

  clearInterval(timer);
  server.close();
  await d.close();
  await rm(d.dir, { recursive: true, force: true });
});

test('drained() does not hang when the transfer was already aborted or the response closed', async () => {
  const res = new EventEmitter();
  const ctrl = new AbortController();
  ctrl.abort();
  await drained(res, ctrl.signal); // would wait forever before the fix
  const res2 = new EventEmitter();
  const p = drained(res2, new AbortController().signal);
  res2.emit('close');
  await p;
  assert.equal(res2.listenerCount('drain') + res2.listenerCount('close'), 0, 'listeners cleaned up');
});

test('a player hanging up while waiting for data ends the request (file is closed)', async () => {
  const d = await fakeDownload();
  await d.arrive(0);
  let waiting = 0, gaveUp = false;
  const entry = {
    name: 'movie.mkv', size: SIZE, path: async () => d.path,
    waitFor: async (start, len, signal) => {
      if (start === 0) return;
      waiting++;
      while (!signal.aborted) await new Promise((r) => setTimeout(r, 10));
      gaveUp = true;
      throw new Error('aborted');
    },
  };
  const server = createRelay({ lookup: async () => entry });
  const port = await listen(server);
  const ctrl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/s/${'c'.repeat(24)}/m.mkv`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  await reader.read();
  while (!waiting) await new Promise((r) => setTimeout(r, 10));
  ctrl.abort();
  for (let i = 0; i < 100 && !gaveUp; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(gaveUp, 'the relay noticed the hang-up and stopped waiting');
  server.close();
  await d.close();
  await rm(d.dir, { recursive: true, force: true });
});

test('status page: on / localhost / off and password', () => {
  const req = (addr, auth) => ({ socket: { remoteAddress: addr }, headers: auth ? { authorization: auth } : {} });
  const basic = (pw) => 'Basic ' + Buffer.from(`anyone:${pw}`).toString('base64');
  assert.equal(statusAccess(req('192.168.1.5'), { mode: 'on' }), null);
  assert.equal(statusAccess(req('192.168.1.5'), { mode: 'off' })[0], 404);
  assert.equal(statusAccess(req('192.168.1.5'), { mode: 'localhost' })[0], 403);
  assert.equal(statusAccess(req('127.0.0.1'), { mode: 'localhost' }), null);
  assert.equal(statusAccess(req('::1'), { mode: 'localhost' }), null);
  assert.equal(statusAccess(req('192.168.1.5'), { mode: 'on', password: 'pw' })[0], 401);
  assert.equal(statusAccess(req('192.168.1.5', basic('nope')), { mode: 'on', password: 'pw' })[0], 401);
  assert.equal(statusAccess(req('192.168.1.5', basic('pw')), { mode: 'on', password: 'pw' }), null);
  assert.equal(statusAccess(req('192.168.1.5', basic('p:w')), { mode: 'on', password: 'p:w' }), null, 'colons in passwords');
});

test('status page and health are not shared cross-site; playback links still are', async () => {
  const server = createRelay({ lookup: async () => null, renderStatus: async () => 'hi', status: { mode: 'on', password: 'pw' } });
  const port = await listen(server);
  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(page.status, 401);
  assert.equal(page.headers.get('access-control-allow-origin'), null);
  assert.match(page.headers.get('www-authenticate'), /Basic/);
  const ok = await fetch(`http://127.0.0.1:${port}/`, { headers: { Authorization: 'Basic ' + Buffer.from('x:pw').toString('base64') } });
  assert.equal(await ok.text(), 'hi');
  const link = await fetch(`http://127.0.0.1:${port}/s/${'d'.repeat(32)}/x.mkv`);
  assert.equal(link.status, 404);
  assert.equal(link.headers.get('access-control-allow-origin'), '*');
  server.close();
});
