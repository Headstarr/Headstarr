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

const PH = 'D:\\media\\headstart\\downloading';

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
