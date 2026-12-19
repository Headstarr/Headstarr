import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkMappings, mapPath } from '../src/paths.js';
import { QbittorrentClient } from '../src/clients/qbittorrent.js';
import { JellyfinClient } from '../src/clients/jellyfin.js';
import { ArrClient } from '../src/clients/arr.js';
import { setLevel } from '../src/log.js';

setLevel('error');

test('mapPath: longest whole-folder prefix wins, separators follow the target', () => {
  const m = [{ from: '/downloads', to: '/data/torrents' }, { from: '/downloads/tv', to: '/mnt/tv' }];
  assert.equal(mapPath('/downloads/movies/A (2020)/a.mkv', m), '/data/torrents/movies/A (2020)/a.mkv');
  assert.equal(mapPath('/downloads/tv/Show/s01e01.mkv', m), '/mnt/tv/Show/s01e01.mkv');
  assert.equal(mapPath('/downloads', m), '/data/torrents');
  assert.equal(mapPath('/downloads-old/x.mkv', m), '/downloads-old/x.mkv', 'not a whole-folder prefix');
  assert.equal(mapPath('/other/x.mkv', m), '/other/x.mkv', 'no match: unchanged');
  assert.equal(mapPath('/DOWNLOADS/x.mkv', m), '/data/torrents/x.mkv', 'case-insensitive');
  assert.equal(mapPath('/downloads/x.mkv', [{ from: '/downloads/', to: 'D:\\Torrents\\' }]), 'D:\\Torrents\\x.mkv');
  assert.equal(mapPath('E:\\Share\\dl\\x.mkv', [{ from: 'E:\\Share', to: '/media' }]), '/media/dl/x.mkv');
  assert.equal(mapPath('/a/b', []), '/a/b');
  assert.equal(mapPath('', m), '');
});

test('checkMappings reports bad entries', () => {
  assert.deepEqual(checkMappings(undefined, 'x'), []);
  assert.deepEqual(checkMappings([{ from: '/a', to: '/b' }], 'x'), []);
  assert.equal(checkMappings({ from: '/a' }, 'x').length, 1);
  assert.equal(checkMappings([{ from: '/a' }, { to: '/b' }], 'x').length, 2);
});

test('qBittorrent: file paths are translated to where Headstart sees them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'headstart-paths-'));
  await mkdir(join(dir, 'movies', 'A (2020)'), { recursive: true });
  await writeFile(join(dir, 'movies', 'A (2020)', 'a.mkv.!qB'), 'x');
  const qb = new QbittorrentClient({ url: 'http://qb', username: '', password: '', pathMappings: [{ from: '/downloads', to: dir }] });
  qb.preferences = async () => ({ temp_path_enabled: false });
  const t = { savePath: '/downloads/movies' };
  assert.equal(await qb.filePath(t, { name: 'A (2020)/a.mkv' }), join(dir, 'movies', 'A (2020)', 'a.mkv.!qB'));
  assert.equal(await qb.filePath(t, { name: 'missing.mkv' }), null);
  await rm(dir, { recursive: true, force: true });
});

test('Jellyfin: library lookup, notifications and placeholder matching use Jellyfin\'s own paths', async () => {
  const posts = [];
  const jf = new JellyfinClient({ url: 'http://jf', apiKey: 'k', pathMappings: [{ from: '/srv/headstart', to: '/media/headstart' }] });
  jf.call = async (path, opts = {}) => {
    if (opts.method === 'POST') { posts.push([path, opts.body]); return null; }
    if (path.startsWith('/Library/VirtualFolders')) return [
      { ItemId: 'other', Name: 'Movies', Locations: ['/media/headstart-old'] },
      { ItemId: 'lib1', Name: 'Downloading', Locations: ['/media/headstart/downloading'] },
    ];
    if (path.startsWith('/Items?')) return { Items: [
      { Id: 'ph', Path: '/media/headstart/downloading/A (2020)/A (2020).strm', ProviderIds: { Tmdb: '1' } },
      { Id: 'real', Path: '/media/movies/A (2020)/a.mkv', ProviderIds: { Tmdb: '1' } },
    ] };
    return null;
  };
  assert.equal((await jf.libraryFor('/srv/headstart/downloading')).id, 'lib1');
  await jf.notifyPaths(['/srv/headstart/downloading/A (2020)'], 'Created');
  assert.equal(posts[0][1].Updates[0].Path, '/media/headstart/downloading/A (2020)');
  assert.equal((await jf.itemByPath('/srv/headstart/downloading/A (2020)/A (2020).strm')).Id, 'ph');
  assert.deepEqual((await jf.movieByTmdb(1, '/srv/headstart/downloading')).map((i) => i.Id), ['real']);
});

test('Sonarr early import is given Sonarr\'s own path', async () => {
  const arr = new ArrClient({ name: 'sonarr', type: 'sonarr', url: 'http://s', apiKey: 'k', category: 'tv', pathMappings: [{ from: '/data', to: '/tv-downloads' }] });
  const asked = [];
  arr.get = async (p) => {
    asked.push(p);
    return [{ path: '/tv-downloads/Pack/e01.mkv', series: { id: 1 }, episodes: [{ id: 5, seasonNumber: 1, episodeNumber: 1 }], rejections: [] }];
  };
  const sent = [];
  arr.post = async (p, body) => { sent.push(body); };
  const r = await arr.importFile('/data/Pack', '/data/Pack/e01.mkv', 1);
  assert.equal(r.ok, true);
  assert.match(asked[0], /folder=%2Ftv-downloads%2FPack/);
  assert.equal(sent[0].files[0].path, '/tv-downloads/Pack/e01.mkv');
});

// Sonarr 4 answers HTTP 500 when given the download id of a torrent that is still downloading.
test('Sonarr early import never sends the download id, and checks the matched series', async () => {
  const arr = new ArrClient({ name: 'sonarr', type: 'sonarr', url: 'http://s', apiKey: 'k', category: 'tv' });
  const asked = [];
  arr.get = async (p) => {
    asked.push(p);
    return [{ path: '/dl/Pack/e01.mkv', series: { id: 7, title: 'Show A' }, episodes: [{ id: 5, seasonNumber: 1, episodeNumber: 1 }], rejections: [] }];
  };
  const sent = [];
  arr.post = async (p, body) => { sent.push(body); };
  assert.equal((await arr.importFile('/dl/Pack', '/dl/Pack/e01.mkv', 7)).ok, true);
  assert.doesNotMatch(asked[0], /downloadId/i);
  assert.equal(sent[0].files[0].downloadId, undefined);
  const wrong = await arr.importFile('/dl/Pack', '/dl/Pack/e01.mkv', 8);
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /Show A/);
  assert.equal(sent.length, 1);
});
