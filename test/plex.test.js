import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlexClient } from '../src/clients/plex.js';
import { withMediaServer, validate } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { setLevel } from '../src/log.js';
import { driveJoin, drivePath } from '../src/placeholders.js';
import { createRelay } from '../src/relay.js';

setLevel('error');
const MB = 1048576;
const PIECE = 4 * MB;
const TOKEN = 'plex-token';
const listen = (s) => new Promise((r) => { s.listen(0, '127.0.0.1', () => r(s.address().port)); });
const close = (s) => new Promise((r) => { s.close(r); s.closeAllConnections(); });
const until = async (check, what) => {
  for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`timed out waiting until ${what}`);
};

/** Every file on the drive, found the way rclone does: follow the links, then HEAD each file. */
async function walk(base, path = '') {
  const page = await fetch(base + path);
  if (page.status === 404) return [];
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const out = [];
  for (const [, href] of (await page.text()).matchAll(/href="([^"]+)"/g)) {
    const url = new URL(href, page.url);
    assert.ok(url.href.startsWith(page.url), 'links stay inside their folder');
    const name = decodeURIComponent(url.pathname.slice(new URL(page.url).pathname.length));
    if (href.endsWith('/')) out.push(...await walk(base, path + name.split('/').map(encodeURIComponent).join('/')));
    else {
      const head = await fetch(url, { method: 'HEAD' });
      out.push({ path: decodeURIComponent(path) + name, size: Number(head.headers.get('content-length')), modified: head.headers.get('last-modified') });
    }
  }
  return out;
}

/**
 * A stand-in for Plex that answers the calls python-plexapi (a widely used client) makes, in the
 * JSON shape Plex uses. Its libraries on the drive are really scanned from `driveUrl`, on request.
 */
async function fakePlex({ drive = 'H:\\', matches = true } = {}) {
  const sections = [];
  const items = new Map(); // ratingKey -> item
  const plex = { sections, items, playing: null, seen: [], driveUrl: null, scans: 0, prefs: [
    { id: 'enableBIFGeneration', type: 'bool', value: false }, { id: 'enableCreditsMarkerGeneration', type: 'bool', value: true },
    { id: 'enableCinemaTrailers', type: 'bool', value: true }, { id: 'enableAdMarkerGeneration', type: 'int', value: 1 }] };

  async function scan(section) {
    const root = section.Location[0].path;
    const found = (await walk(plex.driveUrl)).map((f) => ({ ...f, file: driveJoin(drive, f.path) })).filter((f) => f.file.startsWith(root));
    for (const [k, i] of items) if (i.section === section.key && !found.some((f) => f.file === i.Media[0].Part[0].file)) items.delete(k);
    for (const f of found) {
      if ([...items.values()].some((i) => i.Media[0].Part[0].file === f.file)) continue;
      const key = `ph${items.size + 1}`;
      const id = /\{(tmdb|tvdb)-(\d+)\}/.exec(f.path);
      const ep = /S(\d+)E(\d+)/.exec(f.path);
      items.set(key, { ratingKey: key, section: section.key, type: ep ? 4 : 1, title: 'Film', year: 2024,
        ...(ep ? { parentIndex: Number(ep[1]), index: Number(ep[2]) } : {}),
        guid: matches ? `plex://${ep ? `episode/${id[2]}-${Number(ep[1])}-${Number(ep[2])}` : `movie/${id[2]}`}` : `local://${key}`,
        Media: [{ Part: [{ file: f.file, size: f.size }] }] });
    }
    plex.scans++;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const q = url.searchParams;
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(body ? JSON.stringify({ MediaContainer: body }) : ''); };
    const list = (a) => send(200, a.length ? { size: a.length, Metadata: a } : { size: 0 });
    plex.seen.push(`${req.method} ${url.pathname}`);
    if (req.headers['x-plex-token'] !== TOKEN) return send(401);
    if (req.headers.accept !== 'application/json') return send(400);
    const key = `${req.method} ${url.pathname}`;
    let m;
    if (key === 'GET /library/sections') return send(200, { Directory: sections });
    if (key === 'POST /library/sections') {
      for (const p of ['name', 'type', 'agent', 'scanner', 'language', 'location']) if (!q.get(p)) return send(400);
      sections.push({ key: String(sections.length + 1), title: q.get('name'), type: q.get('type'), agent: q.get('agent'), Location: [{ path: q.get('location') }] });
      return send(201, {});
    }
    if ((m = /^(GET|PUT) \/library\/sections\/(\d+)(\/\w+)?$/.exec(key))) {
      const section = sections.find((s) => s.key === m[2]);
      if (!section) return send(404);
      if (m[3] === '/refresh') { plex.scanning = scan(section); await plex.scanning; return send(200); }
      if (m[3] === '/prefs') return send(200, { Setting: plex.prefs });
      if (m[3] === '/all') {
        if ((section.type === 'movie') !== (q.get('type') === '1')) return send(400);
        return list([...items.values()].filter((i) => i.section === section.key));
      }
      if (m[1] === 'PUT' && !m[3] && q.get('agent')) { for (const p of plex.prefs) if (q.has(`prefs[${p.id}]`)) p.value = p.type === 'int' ? Number(q.get(`prefs[${p.id}]`)) : q.get(`prefs[${p.id}]`) !== '0'; return send(200); }
    }
    if (key === 'GET /library/all') return list([...items.values()].filter((i) => String(i.type) === q.get('type') && (!q.get('guid') || i.guid === q.get('guid'))));
    if ((m = /^GET \/library\/metadata\/(\w+)(\/allLeaves)?$/.exec(key))) {
      if (m[2]) return list([...items.values()].filter((i) => i.show === m[1]));
      return items.has(m[1]) ? list([items.get(m[1])]) : send(404);
    }
    if (key === 'GET /status/sessions' && plex.sessionsFail) return send(500);
    if (key === 'GET /status/sessions') return list(plex.playing ? [items.get(plex.playing)].filter(Boolean) : []);
    if (key === 'GET /:/progress' || key === 'GET /:/scrobble') {
      const item = items.get(q.get('key'));
      if (!item || q.get('identifier') !== 'com.plexapp.plugins.library') return send(400);
      if (key.endsWith('progress')) item.viewOffset = Number(q.get('time')); else item.viewCount = (item.viewCount ?? 0) + 1;
      return send(200);
    }
    return send(404);
  });
  plex.url = `http://127.0.0.1:${await listen(server)}`;
  plex.close = () => close(server);
  return plex;
}

const real = (key, extra) => ({ ratingKey: key, section: '9', type: 1, title: 'Film', year: 2024, Media: [{ Part: [{ file: `D:\\media\\${key}.mkv` }] }], ...extra });

/** Headstarr with one download at 88 of 200 MB (plus its last piece), wired to a fake Plex. */
async function setup({ arr = 'radarr', ...opts } = {}) {
  const plex = await fakePlex(opts);
  const dir = await mkdtemp(join(tmpdir(), 'headstarr-plex-'));
  const cfg = withMediaServer({
    plex: { url: plex.url, token: TOKEN, drive: opts.drive ?? 'H:\\' },
    arrs: [{ type: arr, url: 'http://r', apiKey: 'k', category: arr }],
    stateFile: join(dir, 'state.json'),
  });
  validate(cfg);
  const size = 200 * MB;
  const states = new Array(size / PIECE).fill(0);
  states.fill(2, 0, 88 * MB / PIECE);
  states[states.length - 1] = 2;
  const disk = join(dir, 'film.mkv');
  await writeFile(disk, '');
  await truncate(disk, size);
  const torrent = { hash: 'abc', name: 'Film', category: arr, progress: 0.44, complete: false, size, savePath: 'X' };
  const s = { plex, cfg, states, torrent, size, hasFile: false };
  const media = arr === 'radarr'
    ? { kind: 'movie', arr, movieId: 7, title: 'Film: Part & "Two"', year: 2024, tmdbId: 999, runtime: 100 }
    : { kind: 'episode', arr, seriesId: 3, series: { title: 'Show', year: 2020, tvdbId: 444, runtime: 100 }, episodes: [], queueIds: [1] };
  s.engine = new Engine(cfg, {
    dl: { torrents: async () => (s.removed ? [] : [torrent]), pieceSize: async () => PIECE, files: async () => [{ index: 0, name: 'Release.MKV', size, offset: 0, progress: 0.44 }], pieceStates: async () => states, ensureOrdering: async () => {}, filePath: async () => disk },
    arrs: [{ name: arr, type: arr, category: arr, movieHasFile: async () => s.hasFile, episodeHasFile: async () => s.hasFile,
      parseEpisodes: async () => [{ id: 1, season: 2, episode: 5, runtime: 100 }],
      queueByHash: async () => new Map(s.hasFile ? [] : [['abc', media]]) }],
    jellyfin: new PlexClient({ ...cfg.jellyfin, scanDelayMs: 5 }),
  });
  await s.engine.load();
  s.engine.speed.add('abc', 40 * MB, Date.now() - 20000);
  s.engine.speed.add('abc', 64 * MB, Date.now() - 10000);
  const relay = createRelay({ lookup: (t) => s.engine.lookup(t), drive: { token: s.engine.driveToken, lookup: (p) => s.engine.driveLookup(p) } });
  s.origin = `http://127.0.0.1:${await listen(relay)}`;
  s.base = `${s.origin}/drive/${s.engine.driveToken}/`;
  plex.driveUrl = s.base;
  s.finish = () => { s.hasFile = true; torrent.complete = true; torrent.progress = 1; };
  s.early = () => [...plex.items.values()].find((i) => i.ratingKey.startsWith('ph'));
  s.end = async () => {
    // Let a scan that is waiting or running finish before its servers go away.
    await until(() => !s.engine.jf.scans.size, 'no scan is waiting');
    await new Promise((r) => setTimeout(r, 20));
    await plex.scanning;
    await close(relay);
    await plex.close();
    await rm(dir, { recursive: true, force: true });
  };
  return s;
}

test('a "plex" block needs a token and the drive, and no placeholder folder', () => {
  const arrs = [{ type: 'radarr', url: 'http://r', apiKey: 'k', category: 'radarr' }];
  const cfg = withMediaServer({ plex: { token: 't', drive: '/mnt/headstarr/' }, arrs });
  validate(cfg);
  assert.equal(cfg.jellyfin.type, 'plex');
  assert.equal(cfg.placeholders.moviesDir, '/mnt/headstarr/Movies');
  assert.equal(withMediaServer({ plex: { drive: 'H:' } }).placeholders.tvDir, 'H:\\TV');
  assert.throws(() => validate(withMediaServer({ plex: {}, arrs })), /plex\.token is required[\s\S]*plex\.drive is required/);
  assert.throws(() => withMediaServer({ plex: {}, emby: {} }), /only one of/);
});

test('files on the drive are named the way Plex matches them', () => {
  assert.equal(drivePath({ kind: 'movie', title: 'A: B', year: 2024, tmdbId: 5, quality: 'WEBDL-2160p' }, 'x/y.MKV'), 'Movies/A B (2024) {tmdb-5}/A B (2024) - 2160p.mkv');
  assert.equal(drivePath({ kind: 'episode', series: { title: 'Show', year: 2020, tvdbId: 4 }, fileEpisodes: [{ season: 2, episode: 1 }, { season: 2, episode: 2 }] }, 'y.mp4'),
    'TV/Show (2020) {tvdb-4}/Season 02/Show - S02E01-E02.mp4');
});

test('movie: library made, on the drive early, kept while watched, then handed over', async () => {
  const s = await setup();
  try {
    const { plex, engine } = s;
    await engine.tick();
    assert.deepEqual(plex.sections.map((x) => [x.title, x.type, x.Location[0].path]), [['Downloading Movies', 'movie', 'H:\\Movies']]);
    assert.deepEqual(plex.prefs.map((p) => p.value), [false, false, true, 0], 'detection off, other settings left alone');
    await until(() => s.early(), 'Plex has scanned the drive');
    assert.equal(s.early().Media[0].Part[0].file, 'H:\\Movies\\Film Part & Two (2024) {tmdb-999}\\Film Part & Two (2024).mkv');
    assert.equal(s.early().Media[0].Part[0].size, s.size);
    assert.ok(Date.parse((await walk(s.base))[0].modified) > 0);

    // Finished and imported while someone is still watching: nothing may disappear.
    s.finish();
    await engine.tick();
    assert.equal(Object.keys(engine.state.entries).length, 1, 'the early entry is not taken for the finished film');
    plex.items.set('real', real('real', { guid: 'plex://movie/999' }));
    plex.playing = s.early().ratingKey;
    await engine.tick(); await engine.tick();
    assert.equal((await walk(s.base)).length, 1, 'still on the drive');
    const file = s.base + (await walk(s.base))[0].path.split('/').map(encodeURIComponent).join('/');

    plex.playing = null;
    await engine.tick();
    assert.deepEqual(engine.state.entries, {}, 'handed over');
    assert.deepEqual(await walk(s.base), []);
    await until(() => !s.early(), 'the early entry is gone from Plex');
    assert.ok(plex.items.has('real'));
    assert.equal((await fetch(file, { method: 'HEAD' })).status, 200, 'an open reader may go on');
    assert.ok(!plex.seen.some((x) => /emptyTrash|DELETE/.test(x)));
  } finally { await s.end(); }
});

test('someone still watching keeps the film when the torrent is removed or Plex does not answer', async () => {
  const s = await setup();
  try {
    await s.engine.tick();
    await until(() => s.early(), 'Plex has scanned the drive');
    const url = s.base + (await walk(s.base))[0].path.split('/').map(encodeURIComponent).join('/');
    s.plex.items.set('real', real('real', { guid: 'plex://movie/999' }));
    s.plex.playing = s.early().ratingKey;
    s.finish();
    await s.engine.tick();
    s.removed = true;
    await s.engine.tick();
    const res = await fetch(url, { headers: { Range: `bytes=${150 * MB}-${150 * MB + 9}` } });
    assert.equal(res.status, 206);
    assert.equal((await res.arrayBuffer()).byteLength, 10);

    s.plex.sessionsFail = true;
    s.plex.playing = null;
    await s.engine.tick();
    assert.equal(Object.keys(s.engine.state.entries).length, 1, 'not knowing is not the same as nobody');
    s.plex.sessionsFail = false;
    await s.engine.tick();
    assert.deepEqual(s.engine.state.entries, {});
  } finally { await s.end(); }
});

test('a movie Plex does not recognise is found by title, and its position is copied', async () => {
  const s = await setup({ matches: false, drive: '/mnt/headstarr' });
  try {
    await s.engine.tick();
    await until(() => s.early(), 'Plex has scanned the drive');
    Object.assign(s.early(), { viewOffset: 61000, lastViewedAt: 20 });
    s.plex.items.set('other', real('other', { title: 'Other', guid: 'plex://movie/1', Guid: [{ id: 'tmdb://1' }] }));
    s.plex.items.set('real', real('real', { guid: 'local://1' }));
    s.finish();
    await s.engine.tick();
    assert.deepEqual(s.engine.state.entries, {});
    assert.equal(s.plex.items.get('real').viewOffset, 61000);
    assert.equal(s.plex.items.get('other').viewOffset, undefined);
  } finally { await s.end(); }
});

test('episodes get a TV library and are handed over by series, season and number', async () => {
  const s = await setup({ arr: 'sonarr', matches: false });
  try {
    await s.engine.tick();
    assert.deepEqual(s.plex.sections.map((x) => [x.title, x.type]), [['Downloading TV', 'show']]);
    await until(() => s.early(), 'Plex has scanned the drive');
    assert.match(s.early().Media[0].Part[0].file, /^H:\\TV\\Show \(2020\) \{tvdb-444\}\\Season 02\\Show - S02E05\.mkv$/);
    Object.assign(s.early(), { viewCount: 1, lastViewedAt: 20 });
    s.plex.items.set('show', { ratingKey: 'show', type: 2, title: 'Show', guid: 'plex://show/1', Guid: [{ id: 'tvdb://444' }] });
    s.plex.items.set('e4', real('e4', { type: 4, show: 'show', parentIndex: 2, index: 4, guid: 'plex://episode/4' }));
    s.plex.items.set('e5', real('e5', { type: 4, show: 'show', parentIndex: 2, index: 5, guid: 'plex://episode/5' }));
    s.finish();
    await s.engine.tick();
    assert.deepEqual(s.engine.state.entries, {});
    assert.equal(s.plex.items.get('e5').viewCount, 1);
    assert.equal(s.plex.items.get('e4').viewCount, undefined);
  } finally { await s.end(); }
});

test('jumping far past the download is refused at once; just past it waits', async () => {
  const s = await setup();
  try {
    await s.engine.tick();
    const [f] = await walk(s.base);
    const url = s.base + f.path.split('/').map(encodeURIComponent).join('/');
    const read = (start, ms = 5000) => fetch(url, { headers: { Range: `bytes=${start}-${start + 9}` }, signal: AbortSignal.timeout(ms) });
    assert.equal((await read(100)).status, 206, 'downloaded part');
    assert.equal((await read(s.size - 10)).status, 206, 'end of the file');
    assert.equal((await read(150 * MB)).status, 503, 'far past the download');
    assert.equal((await fetch(url, { method: 'HEAD', headers: { Range: `bytes=${150 * MB}-` } })).status, 206, 'asking about it is fine');
    // Just past the download: no answer until the data arrives, then the data.
    const near = read(100 * MB);
    const first = await Promise.race([near, new Promise((r) => { setTimeout(r, 300, 'waiting'); })]);
    assert.equal(first, 'waiting');
    s.states.fill(2, 0, 104 * MB / PIECE);
    assert.equal((await (await near).arrayBuffer()).byteLength, 10);
    // 30 seconds of a high-bitrate film is more than 32 MB, and that much still waits.
    const [e] = Object.values(s.engine.state.entries);
    assert.equal(await s.engine.tooFar(e, 141 * MB), true);
    assert.equal(await s.engine.tooFar({ ...e, runtimeSec: 100 }, 141 * MB), false);
    s.torrent.complete = true;
    assert.equal(await s.engine.tooFar(e, 150 * MB), false, 'nothing is refused once complete');
  } finally { await s.end(); }
});

test('the drive needs its secret address and is read-only', async () => {
  const s = await setup();
  try {
    await s.engine.tick();
    assert.equal((await fetch(`${s.origin}/drive/`)).status, 404);
    assert.equal((await fetch(`${s.origin}/drive/${'0'.repeat(32)}/`)).status, 404);
    assert.equal((await fetch(s.base, { method: 'PUT', body: 'x' })).status, 404);
    assert.equal((await fetch(`${s.base}Movies/nothing.mkv`)).status, 404);
    assert.equal((await fetch(`${s.base}%`)).status, 400);
    const other = createRelay({ lookup: async () => null });
    const port = await listen(other);
    assert.equal((await fetch(`http://127.0.0.1:${port}/drive/${s.engine.driveToken}/`)).status, 404, 'no drive without Plex');
    await close(other);
  } finally { await s.end(); }
});

test('a drive that is not mounted yet is reported and tried again, and downloads go on', async () => {
  const s = await setup();
  try {
    const { jf } = s.engine;
    const make = jf.createLibrary;
    jf.createLibrary = async () => { throw new Error('HTTP 400'); };
    await s.engine.tick();
    assert.equal(s.engine.status.length, 1);
    delete jf.createLibrary;
    assert.equal(jf.createLibrary, make);
    await s.engine.tick();
    assert.equal(s.plex.sections.length, 0, 'not on every tick');
    s.engine.librariesNextTry = 0;
    await s.engine.tick();
    assert.equal(s.plex.sections.length, 1);
  } finally { await s.end(); }
});

test('Plex sharing one position between libraries is left alone, and a newer one is not overwritten', async () => {
  const plex = await fakePlex();
  try {
    const client = new PlexClient({ url: plex.url, apiKey: TOKEN });
    plex.items.set('a', real('a', { guid: 'plex://movie/1', viewOffset: 5000, lastViewedAt: 10 }));
    plex.items.set('b', real('b', { guid: 'plex://movie/1', viewOffset: 5000, lastViewedAt: 10 }));
    plex.items.set('c', real('c', { guid: 'local://c', viewOffset: 9000, lastViewedAt: 30 }));
    assert.equal(await client.copyUserData('a', 'b'), 1);
    assert.equal(await client.copyUserData('a', 'c'), 0);
    assert.equal(await client.copyUserData('a', 'gone'), 0);
    assert.ok(!plex.seen.some((x) => /progress|scrobble/.test(x)));
    await assert.rejects(new PlexClient({ url: plex.url, apiKey: 'wrong' }).libraries(), /401/);
  } finally { await plex.close(); }
});
