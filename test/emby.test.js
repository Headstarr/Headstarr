import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EmbyClient } from '../src/clients/emby.js';
import { withMediaServer, validate } from '../src/config.js';
import { Engine } from '../src/engine.js';
import { setLevel } from '../src/log.js';
import { placeholderPath } from '../src/placeholders.js';
import { renderStatusPage } from '../src/ui.js';

setLevel('error');
const MB = 1048576;
const PIECE = 4 * MB;
const KEY = 'emby-key';

/**
 * A stand-in for Emby that only answers what Emby's API description (Emby.SDK, openapi_v2)
 * documents: everything under /emby, the key in X-Emby-Token, bodies where they are required.
 * Its "Downloading" library really is scanned from disk, and only when asked to refresh.
 */
async function fakeEmby({ old = false, denyUser = null } = {}) {
  const libs = [];
  const items = new Map();      // id -> { Id, Type, Path, ProviderIds, ... }
  const userData = new Map();   // "user:item" -> data
  const seen = [];
  const users = [{ Id: 'u1', Name: 'Ann' }, { Id: 'u2', Name: 'Ben' }];
  const wrap = (a) => (old ? a : { Items: a, TotalRecordCount: a.length });

  async function scan(lib) {
    for (const [id, i] of items) if (i.lib === lib.ItemId) items.delete(id);
    for (const root of lib.Locations) {
      for (const f of await readdir(root, { recursive: true })) {
        if (!f.endsWith('.strm')) continue;
        const id = /\[tmdbid=(\d+)\]/.exec(f)?.[1];
        items.set(`ph-${f}`.replace(/\W/g, '_'), { lib: lib.ItemId, Type: 'Movie', Path: join(root, f), ProviderIds: id ? { Tmdb: id } : {} });
      }
    }
    for (const [id, i] of items) i.Id = id;
  }

  const server = createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
    const url = new URL(req.url, 'http://x');
    const q = url.searchParams;
    seen.push(`${req.method} ${url.pathname}`);
    if (!url.pathname.startsWith('/emby/')) return send(404);
    if (req.headers['x-emby-token'] !== KEY) return send(401);
    const path = url.pathname.slice(5);
    const body = text ? JSON.parse(text) : undefined;
    const key = `${req.method} ${path}`;
    let m;

    if (key === (old ? 'GET /Library/VirtualFolders' : 'GET /Library/VirtualFolders/Query')) return send(200, wrap(libs));
    if (key === (old ? 'GET /Users' : 'GET /Users/Query')) return send(200, wrap(users));
    if (key === 'POST /Library/VirtualFolders') {
      if (!body?.Name || !body.Paths?.length) return send(400);
      libs.push({ ItemId: `lib${libs.length + 1}`, Name: body.Name, Locations: body.Paths, CollectionType: body.CollectionType, LibraryOptions: body.LibraryOptions });
      return send(204);
    }
    if (key === 'POST /Library/Media/Updated') return send(Array.isArray(body?.Updates) ? 204 : 400);
    if ((m = /^POST \/Items\/([^/]+)\/Refresh$/.exec(key))) {
      if (!body) return send(400);
      const lib = libs.find((l) => l.ItemId === m[1]);
      if (lib) await scan(lib);
      return send(lib || items.has(m[1]) ? 204 : 404);
    }
    if (key === 'GET /Items') {
      const types = q.get('IncludeItemTypes')?.split(',');
      const [prov, id] = (q.get('AnyProviderIdEquals') ?? '').split('.');
      return send(200, { Items: [...items.values()].filter((i) => (!types || types.includes(i.Type))
        && (!q.get('ParentId') || i.lib === q.get('ParentId') || i.series === q.get('ParentId'))
        && (!prov || Object.entries(i.ProviderIds ?? {}).some(([k, v]) => k.toLowerCase() === prov && v === id))) });
    }
    if ((m = /^(GET|POST) \/Users\/([^/]+)\/Items\/([^/]+)(\/UserData)?$/.exec(key))) {
      const [, method, user, item, isData] = m;
      if (!items.has(item) || user === denyUser) return send(404);
      const k = `${user}:${item}`;
      if (method === 'GET' && !isData) return send(200, { ...items.get(item), UserData: userData.get(k) ?? { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false } });
      if (method === 'POST' && isData && body) { userData.set(k, body); return send(204); }
    }
    return send(404);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return { url: `http://127.0.0.1:${server.address().port}`, libs, items, userData, seen, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

const rawConfig = (extra = {}) => ({
  emby: { url: 'http://e', apiKey: KEY, libraryName: 'Downloading' },
  placeholders: { dir: '/x' },
  arrs: [{ type: 'radarr', url: 'http://r', apiKey: 'k', category: 'radarr' }],
  ...extra,
});

test('an "emby" block takes the place of the "jellyfin" one', () => {
  const cfg = withMediaServer(rawConfig());
  validate(cfg);
  assert.equal(cfg.jellyfin.type, 'emby');
  assert.equal(cfg.jellyfin.apiKey, KEY);
  assert.equal(cfg.jellyfin.notifyScan, true, 'defaults still apply');
  assert.equal(cfg.jellyfin.showCountInName, false);
  assert.throws(() => withMediaServer(rawConfig({ jellyfin: { apiKey: 'j' } })), /only one of/);
  assert.throws(() => validate(withMediaServer(rawConfig({ emby: { url: 'http://e' } }))), /emby\.apiKey is required/);
  assert.equal(withMediaServer({}).jellyfin.type, 'jellyfin');
});

test('folder ids are written the way each server documents them', () => {
  const movie = { kind: 'movie', title: 'Film', year: 2024, tmdbId: 5 };
  const at = (type) => placeholderPath({ jellyfin: { type }, placeholders: { dir: 'd' } }, movie, 'f.mkv');
  assert.equal(at('emby'), join('d', 'Film (2024) [tmdbid=5]', 'Film (2024).strm'));
  assert.equal(at('jellyfin'), join('d', 'Film (2024) [tmdbid-5]', 'Film (2024).strm'));
});

test('the status page names the server in use', () => {
  assert.match(renderStatusPage({ server: 'Emby' }), /in Emby's <b>Downloading<\/b> library/);
  assert.match(renderStatusPage({}), /in Jellyfin's <b>Downloading<\/b> library/);
});

for (const old of [false, true]) {
  test(`movie on Emby${old ? ' (older list addresses)' : ''}: library made, playable early, handed over with everyone's place`, async () => {
    const emby = await fakeEmby({ old });
    const dir = await mkdtemp(join(tmpdir(), 'headstarr-emby-'));
    try {
      const cfg = withMediaServer(rawConfig({
        emby: { url: emby.url, apiKey: KEY, libraryName: 'Downloading' },
        stateFile: join(dir, 'state.json'),
        server: { publicBaseUrl: 'http://10.0.0.5:8097' },
        placeholders: { dir: join(dir, 'downloading') },
      }));
      validate(cfg);
      const size = 4000 * MB;
      const states = new Array(size / PIECE).fill(0);
      states.fill(2, 0, 900 * MB / PIECE);
      states[states.length - 1] = 2;
      const torrent = { hash: 'abc', name: 'Film', category: 'radarr', progress: 0.2, complete: false, size, savePath: 'X' };
      let hasFile = false;
      const engine = new Engine(cfg, {
        dl: { torrents: async () => [torrent], pieceSize: async () => PIECE, files: async () => [{ index: 0, name: 'Film.mkv', size, offset: 0, progress: 0.2 }], pieceStates: async () => states, ensureOrdering: async () => {}, filePath: async () => 'X' },
        arrs: [{ name: 'radarr', type: 'radarr', category: 'radarr', movieHasFile: async () => hasFile,
          queueByHash: async () => new Map(hasFile ? [] : [['abc', { kind: 'movie', arr: 'radarr', movieId: 7, title: 'Film', year: 2024, tmdbId: 999, runtime: 100 }]]) }],
        jellyfin: new EmbyClient(cfg.jellyfin),
      });
      await engine.load();
      engine.speed.add('abc', 500 * MB, Date.now() - 20000);
      engine.speed.add('abc', 700 * MB, Date.now() - 10000);
      await engine.tick();
      await engine.tick();
      assert.equal(emby.libs.length, 1, 'library made once');
      assert.equal(emby.libs[0].CollectionType, 'movies');
      assert.equal(emby.libs[0].LibraryOptions.EnableMarkerDetection, false);
      const [entry] = Object.values(engine.state.entries);
      assert.ok(entry, 'playable early');
      assert.match(dirname(entry.placeholder), /\[tmdbid=999\]$/);
      // The library may be made after the first placeholder; have Emby scan it as it would.
      await engine.jf.refreshItem('lib1');
      const [ph] = emby.items.values();
      assert.equal(ph.Path, entry.placeholder);

      emby.userData.set(`u1:${ph.Id}`, { PlaybackPositionTicks: 1234, PlayCount: 1, IsFavorite: false, Played: false });
      emby.items.set('real', { Id: 'real', lib: 'movies', Type: 'Movie', Path: '/media/Film.mkv', ProviderIds: { Tmdb: '999' } });
      emby.items.set('other', { Id: 'other', lib: 'movies', Type: 'Movie', Path: '/media/Other.mkv', ProviderIds: { Tmdb: '1' } });
      emby.userData.set('u1:real', { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: true, Played: false });
      hasFile = true; torrent.complete = true; torrent.progress = 1;
      await engine.tick();
      assert.deepEqual(engine.state.entries, {}, 'handed over');
      assert.equal(emby.userData.get('u1:real').PlaybackPositionTicks, 1234);
      assert.equal(emby.userData.get('u1:real').IsFavorite, true, 'favourite kept');
      assert.equal(emby.userData.has('u2:real'), false, 'nothing written for someone who did not watch');
      assert.deepEqual([...emby.items.keys()], ['real', 'other'], 'early entry gone from Emby');
      assert.ok(emby.seen.every((s) => / \/emby\//.test(s)));
    } finally {
      await emby.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('episodes are matched by series id, season and number', async () => {
  const emby = await fakeEmby();
  try {
    emby.items.set('show', { Id: 'show', Type: 'Series', Path: '/tv/Show', ProviderIds: { Tvdb: '444' } });
    emby.items.set('e1', { Id: 'e1', series: 'show', Type: 'Episode', Path: '/tv/Show/1.mkv', IndexNumber: 1, ParentIndexNumber: 2 });
    emby.items.set('e2', { Id: 'e2', series: 'show', Type: 'Episode', Path: '/tv/Show/2.mkv', IndexNumber: 1, ParentIndexNumber: 3 });
    const client = new EmbyClient({ url: `${emby.url}/emby/`, apiKey: KEY }); // an address ending in /emby works too
    assert.equal((await client.episodeByTvdb(444, 3, 1, '/x')).Id, 'e2');
    assert.equal(await client.episodeByTvdb(9, 3, 1, '/x'), null);
  } finally { await emby.close(); }
});

test('a user who cannot see the library does not stop the others', async () => {
  const emby = await fakeEmby({ denyUser: 'u1' });
  try {
    for (const id of ['a', 'b']) emby.items.set(id, { Id: id, Type: 'Movie' });
    emby.userData.set('u2:a', { PlaybackPositionTicks: 5, Played: false, PlayCount: 1 });
    assert.equal(await new EmbyClient({ url: emby.url, apiKey: KEY }).copyUserData('a', 'b'), 1);
    assert.equal(emby.userData.get('u2:b').PlaybackPositionTicks, 5);
  } finally { await emby.close(); }
});

test('a wrong API key is reported, not mistaken for an older server', async () => {
  const emby = await fakeEmby();
  try {
    await assert.rejects(new EmbyClient({ url: emby.url, apiKey: 'wrong' }).users(), /401/);
    assert.equal(emby.seen.length, 1);
  } finally { await emby.close(); }
});
