import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contiguousPrefix, hasRange, pieceSpan, readiness, SpeedTracker, tailReady } from '../src/planner.js';
import { parseRange } from '../src/relay.js';
import { join } from 'node:path';
import { placeholderPath, safeName } from '../src/placeholders.js';

const MB = 1048576;
const policy = { safetyFactor: 0.75, minBufferMB: 64 };

test('piece span for a file in the middle of a torrent', () => {
  const f = { offset: 10 * MB + 5, size: 3 * MB };
  assert.deepEqual(pieceSpan(f, MB), { first: 10, last: 13 });
});

test('contiguous prefix stops at the first missing piece', () => {
  const f = { offset: 0, size: 10 * MB };
  const s = [2, 2, 2, 0, 2, 2, 2, 2, 2, 2];
  assert.equal(contiguousPrefix(f, MB, s), 3 * MB);
  assert.equal(hasRange(f, MB, s, 0, 3 * MB), true);
  assert.equal(hasRange(f, MB, s, 2 * MB, MB + 1), false);
  assert.equal(tailReady(f, MB, s), true);
});

test('contiguous prefix respects the file offset', () => {
  const f = { offset: 2 * MB + MB / 2, size: 4 * MB };
  const s = [0, 0, 2, 2, 2, 0, 0];
  assert.equal(contiguousPrefix(f, MB, s), 5 * MB - f.offset);
});

test('fully downloaded file counts as complete prefix', () => {
  const f = { offset: 0, size: 2 * MB };
  assert.equal(contiguousPrefix(f, MB, [2, 2]), 2 * MB);
});

test('readiness: fast download starts after the minimum buffer', () => {
  const r = readiness({ fileSize: 4000 * MB, prefix: 100 * MB, tailOk: true, speed: 20 * MB, runtimeSec: 7200, complete: false, policy });
  assert.equal(r.ready, true);
});

test('readiness: too slow waits and estimates when it can start', () => {
  // 40 GB 4K film, 2 h, 3 MB/s: needs ~3.7 h -> not yet.
  const r = readiness({ fileSize: 40960 * MB, prefix: 1024 * MB, tailOk: true, speed: 3 * MB, runtimeSec: 7200, complete: false, policy });
  assert.equal(r.ready, false);
  assert.ok(r.etaSec > 0);
  // After that ETA the condition must hold.
  const later = 1024 * MB + 3 * MB * r.etaSec;
  const r2 = readiness({ fileSize: 40960 * MB, prefix: later + MB, tailOk: true, speed: 3 * MB, runtimeSec: 7200, complete: false, policy });
  assert.equal(r2.ready, true);
});

test('readiness: needs the end of the file and some buffer first', () => {
  assert.equal(readiness({ fileSize: 1000 * MB, prefix: 500 * MB, tailOk: false, speed: 50 * MB, runtimeSec: 3000, policy }).ready, false);
  assert.equal(readiness({ fileSize: 1000 * MB, prefix: 10 * MB, tailOk: true, speed: 50 * MB, runtimeSec: 3000, policy }).ready, false);
  assert.equal(readiness({ fileSize: 1000 * MB, prefix: 500 * MB, tailOk: true, speed: null, runtimeSec: 3000, policy }).ready, false);
});

test('speed tracker averages over the window', () => {
  const s = new SpeedTracker(60);
  s.add('h', 0, 0);
  s.add('h', 10 * MB, 10000);
  assert.equal(s.speed('h', 3), null);
  s.add('h', 20 * MB, 20000);
  assert.equal(s.speed('h', 3), MB);
});

test('range header parsing', () => {
  assert.deepEqual(parseRange('bytes=0-', 100), { start: 0, end: 99, partial: true });
  assert.deepEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19, partial: true });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99, partial: true });
  assert.deepEqual(parseRange(undefined, 100), { start: 0, end: 99, partial: false });
  assert.equal(parseRange('bytes=200-', 100), null);
});

test('placeholder paths carry provider ids', () => {
  // Placeholders live on Headstarr's own machine, so paths use this platform's separator.
  const moviesDir = join('hs', 'movies');
  const tvDir = join('hs', 'tv');
  const cfg = { placeholders: { moviesDir, tvDir } };
  assert.equal(placeholderPath(cfg, { kind: 'movie', title: 'Example Film: Part Two', year: 2024, tmdbId: 222, quality: 'WEBDL-2160p' }, 'x.mkv'),
    join(moviesDir, 'Example Film Part Two (2024) [tmdbid-222]', 'Example Film Part Two (2024) - 2160p.strm'));
  assert.equal(placeholderPath(cfg, { kind: 'episode', series: { title: 'Example Show', year: 2004, tvdbId: 333 }, fileEpisodes: [{ season: 2, episode: 3 }] }, 'x.mkv'),
    join(tvDir, 'Example Show (2004) [tvdbid-333]', 'Season 02', 'Example Show - S02E03.strm'));
  assert.equal(safeName('AC/DC: Live?'), 'AC DC Live');
});
