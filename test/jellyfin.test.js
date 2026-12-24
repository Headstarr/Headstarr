import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JellyfinClient } from '../src/clients/jellyfin.js';

/** A client whose API answers come from `routes` (first matching prefix wins). */
function client(routes, posts = []) {
  const jf = new JellyfinClient({ url: 'http://jf', apiKey: 'k' });
  jf.call = async (path, opts = {}) => {
    if (opts.method === 'POST') { posts.push([path, opts.body]); return null; }
    const hit = Object.keys(routes).find((p) => path.startsWith(p));
    return hit ? routes[hit] : null;
  };
  return jf;
}

const PH = 'D:\\media\\headstarr\\downloading';

// Jellyfin 12 ignores AnyProviderIdEquals and returns every movie; the client must match the id itself.
test('movieByTmdb matches the TMDb id itself and skips the placeholder folder', async () => {
  const jf = client({
    '/Items?': { Items: [
      { Id: 'other', Path: 'D:\\media\\movies\\Other Film (2019)\\a.mkv', ProviderIds: { Tmdb: '111' } },
      { Id: 'ph', Path: `${PH}\\Example Film (2024)\\Example Film (2024) - 2160p.strm`, ProviderIds: { Tmdb: '222' } },
      { Id: 'real', Path: 'D:\\media\\movies-4k\\Example Film (2024)\\e.mkv', ProviderIds: { tmdb: '222' } },
      { Id: 'noids', Path: 'D:\\media\\movies\\x.mkv' },
    ] },
  });
  const found = await jf.movieByTmdb(222, PH);
  assert.deepEqual(found.map((i) => i.Id), ['real']);
  assert.deepEqual((await jf.movieByTmdb(1, PH)).map((i) => i.Id), []);
});

test('movieByTmdb does not treat a sibling folder with a longer name as the placeholder folder', async () => {
  const jf = client({ '/Items?': { Items: [{ Id: 'real', Path: `${PH}-old\\m.mkv`, ProviderIds: { Tmdb: '5' } }] } });
  assert.deepEqual((await jf.movieByTmdb(5, PH)).map((i) => i.Id), ['real']);
});

test('episodeByTvdb only looks inside the series with that TVDB id', async () => {
  const jf = client({
    '/Items?': { Items: [
      { Id: 'wrongShow', Path: 'D:\\media\\tv\\Show B', ProviderIds: { Tvdb: '333' } },
      { Id: 'rightShow', Path: 'D:\\media\\tv\\Show A', ProviderIds: { Tvdb: '444' } },
    ] },
    '/Shows/wrongShow/': { Items: [{ Id: 'showBEp', IndexNumber: 1, ParentIndexNumber: 3 }] },
    '/Shows/rightShow/': { Items: [{ Id: 'showAEp', IndexNumber: 1, ParentIndexNumber: 3 }] },
  });
  assert.equal((await jf.episodeByTvdb(444, 3, 1, PH)).Id, 'showAEp');
  assert.equal(await jf.episodeByTvdb(999, 3, 1, PH), null);
});

test('ensureRealtimeMonitor turns folder watching on once, keeping the other options', async () => {
  const posts = [];
  const jf = client({ '/Library/VirtualFolders': [
    { ItemId: 'lib1', Name: 'Downloading', Locations: [PH],
      LibraryOptions: { EnableRealtimeMonitor: false, EnableTrickplayImageExtraction: false } },
  ] }, posts);
  assert.equal(await jf.ensureRealtimeMonitor(PH), true);
  assert.equal(await jf.ensureRealtimeMonitor(PH), false);
  assert.deepEqual(posts, [['/Library/VirtualFolders/LibraryOptions',
    { Id: 'lib1', LibraryOptions: { EnableRealtimeMonitor: true, EnableTrickplayImageExtraction: false } }]]);
});

test('libraryFor does not match a library whose folder merely starts with the same letters', async () => {
  const jf = client({ '/Library/VirtualFolders': [
    { ItemId: 'wrong', Name: 'Old', Locations: [`${PH}-old`] },
    { ItemId: 'lib1', Name: 'Downloading', Locations: [PH] },
  ] });
  assert.equal((await jf.libraryFor(PH)).id, 'lib1');
});

/**
 * Jellyfin after it refreshed an item that is being watched: the list has the position playback
 * saves, the item itself still answers with an older one until something is written to it.
 */
function refreshedWhileWatching() {
  const jf = new JellyfinClient({ url: 'http://jf', apiKey: 'k' });
  const s = { jf, saved: new Map(), shown: new Map(), writes: [], refuse: null };
  jf.call = async (path, { method = 'GET', body } = {}) => {
    const url = new URL(path, 'http://jf');
    const user = url.searchParams.get('userId');
    if (path === '/Users') return [{ Id: 'u1' }, { Id: 'u2' }];
    if (user === s.refuse) throw new Error('HTTP 403');
    if (url.pathname === '/Items') {
      return { Items: url.searchParams.get('ids').split(',').map((Id) => ({ Id, UserData: s.saved.get(`${user}:${Id}`) ?? { PlaybackPositionTicks: 0, Played: false } })) };
    }
    const id = /^\/UserItems\/(\w+)\/UserData$/.exec(url.pathname)?.[1];
    assert.ok(id, path);
    const key = `${user}:${id}`;
    if (method === 'GET') return s.shown.get(key) ?? { PlaybackPositionTicks: 0, Played: false };
    s.writes.push(key); s.saved.set(key, body); s.shown.set(key, body);
    return null;
  };
  return s;
}
const at = (PlaybackPositionTicks, Played = false) => ({ PlaybackPositionTicks, Played, PlayCount: 1 });

test('the current watch position is handed over, not the one Jellyfin still shows', async () => {
  const s = refreshedWhileWatching();
  s.saved.set('u1:ph', at(246)); s.shown.set('u1:ph', at(215));
  assert.equal(await s.jf.copyUserData('ph', 'real'), 1);
  assert.equal(s.saved.get('u1:real').PlaybackPositionTicks, 246);
  s.refuse = 'u1'; // someone without access to the library does not stop the others
  s.saved.set('u2:ph', at(9));
  assert.equal(await s.jf.copyUserData('ph', 'real'), 1);
  assert.equal(s.saved.get('u2:real').PlaybackPositionTicks, 9);
});

test('an old position on an early entry is put right once the viewer has stopped', async () => {
  const s = refreshedWhileWatching();
  s.shown.set('u1:ph', at(215));
  let now = 0;
  const tick = (ids = ['ph', 'other']) => s.jf.repairUserData(ids, now += 10000);
  for (const p of [220, 220, 230, 230, 246]) { // still playing, seen twice between two saves: hands off
    s.saved.set('u1:ph', at(p));
    assert.equal(await tick(), 0);
  }
  assert.equal(await tick(), 0);
  assert.equal(await tick(), 1);
  assert.equal(s.shown.get('u1:ph').PlaybackPositionTicks, 246);
  assert.equal(await tick(), 0);
  // They go on watching, and finish.
  s.saved.set('u1:ph', at(0, true));
  for (const n of [0, 0, 1]) assert.equal(await tick(['ph']), n);
  assert.equal(s.shown.get('u1:ph').Played, true);
  assert.deepEqual(s.writes, ['u1:ph', 'u1:ph'], 'nothing written for anyone else, or twice');
  assert.equal(await s.jf.repairUserData([]), 0);
});
