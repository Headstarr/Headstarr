import { request } from '../http.js';
import { mapPath } from '../paths.js';

export const normPath = (p) => (p ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
/** True when `path` is inside `dir` (no `dir` means nothing is excluded). */
export const under = (path, dir) => !!dir && normPath(path).startsWith(normPath(dir) + '\\');
/** True when `path` is `dir` itself or inside it. */
const within = (path, dir) => !!dir && (normPath(path) === normPath(dir) || under(path, dir));
/** True when the item carries this provider id (keys are matched case-insensitively). */
export function hasProviderId(item, provider, id) {
  if (id === undefined || id === null || id === '') return false;
  const key = Object.keys(item?.ProviderIds ?? {}).find((k) => k.toLowerCase() === provider.toLowerCase());
  return key !== undefined && String(item.ProviderIds[key]) === String(id);
}

// Players report their position about every 10 seconds; one that stands still for longer than this
// is not moving any more.
const SETTLED_MS = 15000;

/** Jellyfin API: scans, lookups, and carrying watch progress over to the final item. */
export class JellyfinClient {
  /** What logs and the status page call the media server. */
  serverName = 'Jellyfin';

  constructor({ url, apiKey, pathMappings = [] }) {
    this.base = url.replace(/\/+$/, '');
    this.headers = { Authorization: `MediaBrowser Token="${apiKey}"` };
    // Headstarr's paths -> the same folders as Jellyfin sees them (Docker volume layouts differ).
    this.pathMappings = pathMappings;
  }

  /** A path as Jellyfin sees it. */
  jfPath(p) {
    return mapPath(p, this.pathMappings);
  }

  call(path, opts = {}) {
    return request(`${this.base}${path}`, { headers: this.headers, timeoutMs: 60000, ...opts });
  }

  /** Ask Jellyfin to look at specific paths now (cheaper than a full library scan). */
  async notifyPaths(paths, updateType = 'Modified') {
    if (!paths.length) return;
    await this.call('/Library/Media/Updated', {
      method: 'POST',
      body: { Updates: paths.map((p) => ({ Path: this.jfPath(p), UpdateType: updateType })) },
    });
  }

  async libraries() {
    return (await this.call('/Library/VirtualFolders')) ?? [];
  }

  /** The library ({ id, name }) whose folder contains `dir` (cached until forgetLibraries()). */
  async libraryFor(dir) {
    this.libCache ??= new Map();
    if (this.libCache.has(dir)) return this.libCache.get(dir);
    const target = this.jfPath(dir);
    const lib = (await this.libraries()).find((l) => (l.Locations ?? []).some((loc) => within(target, loc)));
    const found = lib ? { id: lib.ItemId, name: lib.Name, options: lib.LibraryOptions } : null;
    if (found?.id) this.libCache.set(dir, found);
    return found;
  }

  async libraryIdFor(dir) {
    return (await this.libraryFor(dir))?.id ?? null;
  }

  forgetLibraries() {
    this.libCache?.clear();
  }

  /** Create a movie library named `name` for `dir`, set up for placeholders. */
  async createLibrary(dir, name) {
    const options = {
      PathInfos: [{ Path: this.jfPath(dir) }],
      // Never read still-downloading files for thumbnails, chapters or loudness.
      EnableTrickplayImageExtraction: false, ExtractTrickplayImagesDuringLibraryScan: false,
      EnableChapterImageExtraction: false, ExtractChapterImagesDuringLibraryScan: false,
      EnableLUFSScan: false, EnablePhotos: false, AutomaticallyAddToCollection: false,
      // Without folder watching Jellyfin ignores "new file here" notices for the library.
      EnableRealtimeMonitor: true,
    };
    await this.call(`/Library/VirtualFolders?name=${encodeURIComponent(name)}&collectionType=movies&refreshLibrary=false`, {
      method: 'POST', body: { LibraryOptions: options },
    });
    this.forgetLibraries();
    return this.libraryFor(dir);
  }

  /**
   * Turn on folder watching for the library at `dir` if it is off (libraries made before it was
   * part of createLibrary, or changed by hand). Returns true when it changed something.
   */
  async ensureRealtimeMonitor(dir) {
    const lib = await this.libraryFor(dir);
    if (!lib?.id || !lib.options || lib.options.EnableRealtimeMonitor) return false;
    const options = { ...lib.options, EnableRealtimeMonitor: true };
    await this.call('/Library/VirtualFolders/LibraryOptions', { method: 'POST', body: { Id: lib.id, LibraryOptions: options } });
    lib.options = options;
    return true;
  }

  /**
   * Change the name users see for the library at `dir` (e.g. "Downloading (2)").
   * Jellyfin's real rename only takes effect after a full library scan and leaves ghost entries;
   * editing the library item's display name (and locking it) is instant and survives refreshes.
   */
  async setLibraryDisplayName(dir, name) {
    const lib = await this.libraryFor(dir);
    if (!lib?.id) return false;
    const [user] = await this.users();
    const item = await this.call(`/Items/${lib.id}${user ? `?userId=${user.Id}` : ''}`);
    if (!item || item.Name === name) return false;
    item.Name = name;
    item.LockedFields = [...new Set([...(item.LockedFields ?? []), 'Name'])];
    await this.call(`/Items/${lib.id}`, { method: 'POST', body: item });
    return true;
  }

  /**
   * The library's name as users see it on their home screen (first user who has it), or null.
   * This can lag behind the stored name: Jellyfin sometimes keeps an old copy of the library in
   * memory until it restarts.
   */
  async viewName(dir) {
    const lib = await this.libraryFor(dir);
    if (!lib?.id) return null;
    for (const u of await this.users()) {
      const views = await this.call(`/UserViews?userId=${u.Id}`).catch(() => null);
      const v = (views?.Items ?? []).find((i) => i.Id === lib.id);
      if (v) return v.Name ?? null;
    }
    return null;
  }
  /** Rescan a folder/library; `replaceMetadata` re-reads local .nfo files for an item. */
  async refreshItem(id, { replaceMetadata = false } = {}) {
    const mode = replaceMetadata ? 'FullRefresh&ReplaceAllMetadata=true' : 'Default';
    await this.call(`/Items/${id}/Refresh?Recursive=true&MetadataRefreshMode=${mode}&ImageRefreshMode=Default`, { method: 'POST' });
  }

  async users() {
    return (await this.call('/Users')) ?? [];
  }

  /** Items whose file path equals `path` (used to find a placeholder's item). */
  async itemByPath(path, parentId) {
    const res = await this.call(`/Items?Recursive=true&Fields=Path,ProviderIds${parentId ? `&ParentId=${parentId}` : ''}&IncludeItemTypes=Movie,Episode`);
    const want = normPath(this.jfPath(path));
    return (res?.Items ?? []).find((i) => normPath(i.Path) === want) ?? null;
  }

  /**
   * Movies with this TMDb id whose files are NOT under `excludeDir` (the placeholder folder).
   * The id is matched here: Jellyfin 10.11+/12 ignores AnyProviderIdEquals and returns every movie.
   */
  async movieByTmdb(tmdbId, excludeDir) {
    const res = await this.call(`/Items?Recursive=true&IncludeItemTypes=Movie&AnyProviderIdEquals=Tmdb.${tmdbId}&Fields=Path,ProviderIds`);
    const exclude = excludeDir && this.jfPath(excludeDir);
    return (res?.Items ?? []).filter((i) => hasProviderId(i, 'Tmdb', tmdbId) && !under(i.Path, exclude));
  }

  async episodeByTvdb(seriesTvdbId, season, episode, excludeDir) {
    const sr = await this.call(`/Items?Recursive=true&IncludeItemTypes=Series&AnyProviderIdEquals=Tvdb.${seriesTvdbId}&Fields=Path,ProviderIds`);
    const exclude = excludeDir && this.jfPath(excludeDir);
    for (const s of sr?.Items ?? []) {
      if (!hasProviderId(s, 'Tvdb', seriesTvdbId) || under(s.Path, exclude)) continue;
      const eps = await this.call(`/Shows/${s.Id}/Episodes?Season=${season}&Fields=Path`);
      const hit = (eps?.Items ?? []).find((e) => e.IndexNumber === episode && e.ParentIndexNumber === season);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * What one user has watched of these items: item id -> UserData.
   * Read from the item list on purpose. Playback saves positions through its own copy of the item.
   * When a refresh replaces the item meanwhile (Jellyfin refreshes a new item about a minute after it
   * appears), /UserItems/{id}/UserData keeps answering with the position from before the refresh,
   * while the list has the current one (seen on Jellyfin 12.4; its code
   * reads the same in 10.11).
   */
  async userDataOf(userId, ids) {
    const res = await this.call(`/Items?ids=${ids.join(',')}&userId=${userId}&enableUserData=true`);
    return new Map((res?.Items ?? []).filter((i) => i.UserData).map((i) => [i.Id, i.UserData]));
  }

  /**
   * Put the current position back on items that still show an older one (see userDataOf), so that
   * Resume in Jellyfin starts at the right place. Call it regularly: a position is only looked at
   * once it has stopped moving (never during playback), and only once. Returns how many were put right.
   */
  async repairUserData(ids, now = Date.now()) {
    if (!ids.length) return 0;
    this.positions ??= new Map(); // "user:item" -> { at, since, checked }
    let repaired = 0;
    for (const u of await this.users()) {
      const current = await this.userDataOf(u.Id, ids).catch(() => new Map());
      for (const [id, d] of current) {
        const at = `${d.PlaybackPositionTicks ?? 0}:${!!d.Played}`;
        const key = `${u.Id}:${id}`;
        const last = this.positions.get(key);
        if (last?.at !== at) { this.positions.set(key, { at, since: now, checked: at === '0:false' }); continue; }
        if (last.checked || now - last.since < SETTLED_MS) continue;
        const shown = await this.call(`/UserItems/${id}/UserData?userId=${u.Id}`).catch(() => null);
        if (!shown) continue;
        if (`${shown.PlaybackPositionTicks ?? 0}:${!!shown.Played}` !== at) {
          await this.writeUserData(u.Id, id, d);
          repaired++;
        }
        last.checked = true;
      }
    }
    return repaired;
  }

  async writeUserData(userId, id, d) {
    await this.call(`/UserItems/${id}/UserData?userId=${userId}`, {
      method: 'POST',
      body: { PlaybackPositionTicks: d.PlaybackPositionTicks, Played: d.Played, LastPlayedDate: d.LastPlayedDate, PlayCount: d.PlayCount },
    });
  }

  /** Copy resume position / played state for every user from one item to another. */
  async copyUserData(fromId, toId) {
    let copied = 0;
    for (const u of await this.users()) {
      const d = (await this.userDataOf(u.Id, [fromId]).catch(() => null))?.get(fromId);
      if (!d || (!d.PlaybackPositionTicks && !d.Played)) continue;
      await this.writeUserData(u.Id, toId, d);
      copied++;
    }
    return copied;
  }
}
