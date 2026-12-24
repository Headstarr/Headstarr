import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Engine } from '../src/engine.js';
import { setLevel } from '../src/log.js';

setLevel('warn');
const MB = 1048576;
const PIECE = 4 * MB;

function fakes({ fileSizeMB = 2000, runtime = 120, kind = 'movie', files } = {}) {
  const hash = 'abc123';
  const size = fileSizeMB * MB;
  const torrent = { hash, name: 'Some.Movie.2024', category: kind === 'movie' ? 'radarr' : 'sonarr', progress: 0, complete: false, size, savePath: 'X:\\dl', sequential: true, firstLast: true };
  const layout = files ?? [{ index: 0, name: 'Some.Movie.2024/Some.Movie.2024.mkv', size, offset: 0, progress: 0 }];
  const total = layout.reduce((s, f) => s + f.size, 0);
  torrent.size = total;
  const states = new Array(Math.ceil(total / PIECE)).fill(0);
  const calls = { imports: [], notify: [], copied: [] };
  let hasFile = false;
  const epHasFile = new Set();

  const dl = {
    torrents: async () => [torrent],
    pieceSize: async () => PIECE,
    files: async () => layout,
    pieceStates: async () => states,
    ensureOrdering: async () => {},
    filePath: async (t, f) => `X:\\dl\\${f.name}`,
  };
  const movieArr = {
    name: 'radarr', type: 'radarr', category: 'radarr',
    queueByHash: async () => new Map(hasFile ? [] : [[hash, { kind: 'movie', arr: 'radarr', movieId: 7, title: 'Some Movie', year: 2024, tmdbId: 999, runtime }]]),
    movieHasFile: async () => hasFile,
  };
  const tvArr = {
    name: 'sonarr', type: 'sonarr', category: 'sonarr',
    queueByHash: async () => new Map([[hash, { kind: 'episode', arr: 'sonarr', seriesId: 3, series: { title: 'Show', year: 2020, tvdbId: 555, runtime: 45 }, episodes: [] }]]),
    parseEpisodes: async (name) => { const m = /E(\d\d)/.exec(name); return [{ id: Number(m[1]), season: 1, episode: Number(m[1]), runtime: 45 }]; },
    episodeHasFile: async (id) => epHasFile.has(id),
    importFile: async (folder, path) => { calls.imports.push(path); return { ok: true, episodes: [path] }; },
  };
  calls.refreshed = []; calls.renamed = []; calls.repaired = [];
  let libName = 'Downloading now';
  const jellyfin = {
    notifyPaths: async (p, t) => calls.notify.push(t),
    libraryIdFor: async () => 'lib1',
    libraryFor: async () => ({ id: 'lib1', name: libName }),
    createLibrary: async () => ({ id: 'lib1', name: 'Downloading' }),
    ensureRealtimeMonitor: async () => false,
    setLibraryDisplayName: async (dir, to) => { if (to === libName) return false; calls.renamed.push(to); libName = to; return true; },
    forgetLibraries: () => {},
    itemByPath: async () => ({ Id: 'ph1' }),
    refreshItem: async (id, o) => { calls.refreshed.push([id, !!o?.replaceMetadata]); },
    movieByTmdb: async () => [{ Id: 'real1' }],
    episodeByTvdb: async () => ({ Id: 'realEp' }),
    repairUserData: async (ids) => { calls.repaired.push(...ids); return 0; },
    copyUserData: async (from, to) => { calls.copied.push([from, to]); return 1; },
  };
  const fill = (bytes) => { for (let p = 0; p < states.length && p * PIECE < bytes; p++) states[p] = 2; };
  return { torrent, states, layout, calls, dl, movieArr, tvArr, jellyfin, fill, setHasFile: (v) => { hasFile = v; }, epHasFile };
}

async function setup(f, arr, { single = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'headstarr-engine-'));
  const cfg = {
    stateFile: join(dir, 'state.json'),
    server: { publicBaseUrl: 'http://10.0.0.5:8097' },
    jellyfin: { notifyScan: true, libraryName: single ? 'Downloading' : '' },
    placeholders: single ? { dir: join(dir, 'all') } : { moviesDir: join(dir, 'movies'), tvDir: join(dir, 'tv') },
    policy: { safetyFactor: 0.75, minBufferMB: 64, speedWindowSeconds: 120, minSpeedSamples: 3, fallbackMovieMinutes: 100, fallbackEpisodeMinutes: 45, earlyImportPacks: true, videoExtensions: ['.mkv', '.mp4'], minVideoMB: 80 },
  };
  const engine = new Engine(cfg, { dl: f.dl, arrs: [arr], jellyfin: f.jellyfin });
  await engine.load(); // creates the install secret, like a first start
  return { dir, cfg, engine };
}

test('movie: waits while too slow, becomes playable, then hands over', async () => {
  const f = fakes({ fileSizeMB: 4000, runtime: 100 });
  const { dir, cfg, engine } = await setup(f, f.movieArr);
  const last = f.states.length - 1;
  f.states[last] = 2; // tail first

  // Two past samples at 0.2 MB/s; the engine adds the "now" sample itself (140 MB).
  // 4 GB in 100 min needs ~0.9 MB/s, so this is far too slow.
  const now = Date.now();
  engine.speed.add(f.torrent.hash, 100 * MB, now - 200000);
  engine.speed.add(f.torrent.hash, 120 * MB, now - 100000);
  f.fill(140 * MB);
  f.torrent.progress = 140 / 4000;
  await engine.tick();
  assert.equal(Object.keys(engine.state.entries).length, 0, 'not playable while too slow');
  assert.match(engine.status[0].files[0].note, /too slow/);

  // Now fast: 20 MB/s (500 -> 700 -> 900 MB over 20 s).
  engine.speed.forget(f.torrent.hash);
  engine.speed.add(f.torrent.hash, 500 * MB, Date.now() - 20000);
  engine.speed.add(f.torrent.hash, 700 * MB, Date.now() - 10000);
  f.fill(900 * MB);
  f.torrent.progress = 900 / 4000;
  await engine.tick();
  const entries = Object.values(engine.state.entries);
  assert.equal(entries.length, 1, 'playable now');
  const strm = await readFile(entries[0].placeholder, 'utf8');
  assert.match(strm, /^http:\/\/10\.0\.0\.5:8097\/s\/[a-f0-9]{32}\/Some\.Movie\.2024\.mkv/);
  assert.match(entries[0].placeholder, /Some Movie \(2024\) \[tmdbid-999\]/);
  assert.ok(f.calls.notify.includes('Created'));

  // Relay lookup waits for data and resolves once pieces exist.
  const look = await engine.lookup(entries[0].token);
  await look.waitFor(0, MB, new AbortController().signal);

  // Download completes, Radarr imports -> hand-over with progress copied.
  f.torrent.complete = true; f.torrent.progress = 1;
  f.setHasFile(true);
  await engine.tick();
  assert.equal(Object.keys(engine.state.entries).length, 0, 'placeholder retired');
  assert.equal(existsSync(entries[0].placeholder), false, 'placeholder file removed');
  assert.deepEqual(f.calls.copied, [['ph1', 'real1']]);
  assert.ok(f.calls.repaired.includes('ph1'), 'positions are kept right while it is early');
  assert.ok(await engine.lookup(entries[0].token), 'still served for a while after hand-over');
  await rm(dir, { recursive: true, force: true });
});

test('links are keyed with a per-install secret; entries from older versions keep their link', async () => {
  const f = fakes({ fileSizeMB: 2000, runtime: 100 });
  const { dir, engine } = await setup(f, f.movieArr);
  assert.match(engine.state.secret, /^[a-f0-9]{64}$/);
  const { tokenFor } = await import('../src/placeholders.js');
  assert.notEqual(tokenFor('abc123', 0, 'one'), tokenFor('abc123', 0, 'two'), 'different installs, different links');

  // An entry written by an older version (unkeyed token) must be found again, not duplicated.
  const legacy = 'a'.repeat(24);
  engine.state.entries[legacy] = { token: legacy, hash: f.torrent.hash, fileIndex: 0, fileName: 'x.mkv', size: 1, offset: 0, pieceSize: PIECE,
    arr: 'radarr', media: { kind: 'movie', movieId: 7, tmdbId: 999, title: 'Some Movie', year: 2024 }, placeholder: join(dir, 'x.strm'), createdAt: new Date().toISOString() };
  f.states[f.states.length - 1] = 2;
  engine.speed.add(f.torrent.hash, 500 * MB, Date.now() - 20000);
  engine.speed.add(f.torrent.hash, 700 * MB, Date.now() - 10000);
  f.fill(900 * MB); f.torrent.progress = 900 / 2000;
  await engine.tick();
  assert.deepEqual(Object.keys(engine.state.entries), [legacy]);
  assert.equal(engine.status[0].files[0].note, 'playable now');
  await rm(dir, { recursive: true, force: true });
});

test('movie: request cancelled (deleted from Radarr) removes the placeholder right away', async () => {
  const f = fakes({ fileSizeMB: 2000, runtime: 100 });
  const { dir, engine } = await setup(f, f.movieArr);
  f.states[f.states.length - 1] = 2;
  engine.speed.add(f.torrent.hash, 500 * MB, Date.now() - 20000);
  engine.speed.add(f.torrent.hash, 700 * MB, Date.now() - 10000);
  f.fill(900 * MB);
  f.torrent.progress = 900 / 2000;
  await engine.tick();
  const [entry] = Object.values(engine.state.entries);
  assert.ok(entry, 'playable first');

  // Radarr now answers 404 for the movie; the torrent is still in the client.
  f.setHasFile(null);
  await engine.tick();
  assert.equal(Object.keys(engine.state.entries).length, 0, 'entry dropped');
  assert.equal(existsSync(entry.placeholder), false, 'placeholder file removed');
  assert.equal(await engine.lookup(entry.token), null, 'no longer served');
  await rm(dir, { recursive: true, force: true });
});

test('season pack: finished episodes are imported early, current one becomes playable', async () => {
  const size = 500 * MB;
  const files = [1, 2, 3].map((e, i) => ({ index: i, name: `Show.S01/Show.S01E0${e}.mkv`, size, offset: i * size, progress: 0 }));
  const f = fakes({ kind: 'episode', files });
  const { dir, engine } = await setup(f, f.tvArr);
  files[0].progress = 1;               // E01 done
  f.fill(size + 200 * MB);              // E02 partly
  f.states[Math.floor((2 * size - 1) / PIECE)] = 2; // E02 tail
  // 10 MB/s: 600 -> 700 -> 800 MB (the engine adds the last sample from progress).
  engine.speed.add(f.torrent.hash, 600 * MB, Date.now() - 20000);
  engine.speed.add(f.torrent.hash, 700 * MB, Date.now() - 10000);
  f.torrent.progress = 800 / 1500;
  await engine.tick();
  assert.deepEqual(f.calls.imports, ['X:\\dl\\Show.S01/Show.S01E01.mkv'], 'E01 imported early');
  const entries = Object.values(engine.state.entries);
  assert.equal(entries.length, 1, 'E02 playable early');
  assert.match(entries[0].placeholder, /Season 01[\\/]Show - S01E02\.strm$/);
  // E01 is not imported twice.
  await engine.tick();
  assert.equal(f.calls.imports.length, 1);
  await rm(dir, { recursive: true, force: true });
});

test('single library: episode gets an .nfo + poster, library name carries the count, rescans on hand-over', async () => {
  const size = 500 * MB;
  const files = [{ index: 0, name: 'Show.S01E02.mkv', size, offset: 0, progress: 0 }];
  const f = fakes({ kind: 'episode', files });
  f.tvArr.queueByHash = async () => new Map(f.epHasFile.has(2) ? [] : [[f.torrent.hash, { kind: 'episode', arr: 'sonarr', seriesId: 3, series: { title: 'Show', year: 2020, tvdbId: 555, runtime: 45, posterUrl: 'http://img.example/poster.jpg' }, episodes: [] }]]);
  f.tvArr.parseEpisodes = async () => [{ id: 2, season: 1, episode: 2, runtime: 45, title: 'Pilot & More', overview: 'Things <happen>.', airDate: '2020-01-08' }];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(Buffer.from('JPEG'), { status: 200 });
  try {
    const { dir, engine } = await setup(f, f.tvArr, { single: true });
    f.fill(200 * MB); f.states[f.states.length - 1] = 2;
    engine.speed.add(f.torrent.hash, 100 * MB, Date.now() - 20000);
    engine.speed.add(f.torrent.hash, 150 * MB, Date.now() - 10000);
    f.torrent.progress = 200 / 500;
    await engine.tick();
    const [e] = Object.values(engine.state.entries);
    assert.ok(e, 'episode playable early');
    assert.match(e.placeholder, /all[\\/]Show - S01E02[\\/]Show - S01E02\.strm$/);
    const nfo = await readFile(e.placeholder.replace(/\.strm$/, '.nfo'), 'utf8');
    assert.match(nfo, /<title>Show · S01E02 · Pilot &amp; More<\/title>/);
    assert.match(nfo, /<plot>Things &lt;happen&gt;\.<\/plot>/);
    assert.match(nfo, /<lockdata>true<\/lockdata>/);
    assert.equal(await readFile(join(dirname(e.placeholder), 'poster.jpg'), 'utf8'), 'JPEG');
    assert.deepEqual(f.calls.renamed, ['Downloading (1)']);
    assert.ok(f.calls.refreshed.some(([id, full]) => id === 'lib1' && !full), 'library rescanned right after adding');

    await engine.tick(); // Jellyfin "sees" it -> nfo re-read once
    assert.ok(f.calls.refreshed.some(([id, full]) => id === 'ph1' && full), 'item metadata re-read');

    f.epHasFile.add(2); f.torrent.complete = true; f.torrent.progress = 1;
    const before = f.calls.refreshed.length;
    // count changed, so the name is updated on this tick
    await engine.tick();
    assert.equal(Object.keys(engine.state.entries).length, 0, 'handed over');
    assert.equal(existsSync(dirname(e.placeholder)), false, 'folder with nfo + poster removed');
    assert.ok(f.calls.refreshed.slice(before).some(([id]) => id === 'lib1'), 'library rescanned after removal');
    assert.deepEqual(f.calls.copied, [['ph1', 'realEp']]);
    assert.deepEqual(f.calls.renamed, ['Downloading (1)', 'Downloading (0)']);
    await rm(dir, { recursive: true, force: true });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('library name: a stale name on home screens is detected and reported; count can be turned off', async () => {
  const f = fakes();
  let seen = 'Downloading (1)';
  f.jellyfin.viewName = async () => seen;
  const { dir, cfg, engine } = await setup(f, f.movieArr, { single: true });
  await engine.updateLibraryName();
  assert.equal(engine.libraryName, 'Downloading (0)');
  assert.equal(engine.staleName, undefined, 'not checked straight after a rename');

  engine.libraryNameCheckedAt = 0; // 5-minute re-check is due
  await engine.updateLibraryName();
  assert.deepEqual([engine.staleName.seen, engine.staleName.want], ['Downloading (1)', 'Downloading (0)']);
  assert.match(engine.renderStatus(), /Restarting Jellyfin fixes this/);

  seen = 'Downloading (0)';
  engine.libraryNameCheckedAt = 0;
  await engine.updateLibraryName();
  assert.equal(engine.staleName, null, 'cleared once Jellyfin shows the right name');

  cfg.jellyfin.showCountInName = false;
  await engine.updateLibraryName();
  assert.equal(f.calls.renamed.at(-1), 'Downloading');
  await rm(dir, { recursive: true, force: true });
});
test("finished season pack imported early is taken off Sonarr's queue, and only then", async () => {
  const f = fakes({ kind: 'episode' });
  const { dir, engine } = await setup(f, f.tvArr);
  const removed = [];
  const arr = { name: 'sonarr', removeFromQueue: async (ids) => { removed.push(ids); } };
  const t = { hash: 'abc123', complete: true };
  const media = (over = {}) => ({ kind: 'episode', series: { title: 'Show' }, queueIds: [11, 12], trackedState: 'importBlocked',
    statusMessages: ['Episode file already imported at 1/1/2026', 'Episode file already imported at 1/1/2026'], ...over });

  assert.equal(await engine.finishPack(arr, t, media()), false, 'nothing imported early by Headstarr');
  engine.state.earlyImported['abc123:0'] = new Date().toISOString();
  assert.equal(await engine.finishPack(arr, { ...t, complete: false }, media()), false, 'still downloading');
  assert.equal(await engine.finishPack(arr, t, media({ trackedState: 'importPending' })), false, 'Sonarr not blocked');
  assert.equal(await engine.finishPack(arr, t, media({ statusMessages: ['Episode file already imported', 'Not enough free space'] })), false, 'another problem');
  assert.equal(await engine.finishPack(arr, t, media({ statusMessages: [] })), false, 'no reason given');
  assert.deepEqual(removed, []);
  assert.equal(await engine.finishPack(arr, t, media()), true);
  assert.deepEqual(removed, [[11, 12]]);
  await rm(dir, { recursive: true, force: true });
});

test('an early entry made by an older version gets its watch position looked after too', async () => {
  const f = fakes({ fileSizeMB: 4000, runtime: 100 });
  const { dir, engine } = await setup(f, f.movieArr);
  f.torrent.progress = 0.2;
  engine.state.entries.t = { token: 't', hash: f.torrent.hash, fileIndex: 0, fileName: 'x.mkv', size: 1, offset: 0, pieceSize: PIECE,
    arr: f.movieArr.name, media: { kind: 'movie', movieId: 1, tmdbId: 1 }, placeholder: join(dir, 'movies', 'x', 'x.strm'),
    createdAt: new Date().toISOString(), seenInJellyfin: new Date().toISOString() };
  await engine.tick();
  assert.deepEqual(f.calls.repaired, ['ph1']);
  await rm(dir, { recursive: true, force: true });
});
