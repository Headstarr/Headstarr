import { log } from '../log.js';
import { JellyfinClient, normPath, under, hasProviderId } from './jellyfin.js';

/**
 * Emby API (experimental: written from Emby's published API description, not yet run against a
 * real server). Jellyfin was forked from Emby, so most calls are shared; this overrides the ones
 * that differ.
 */
export class EmbyClient extends JellyfinClient {
  serverName = 'Emby';

  constructor(opts) {
    super(opts);
    // Emby's API lives under /emby.
    if (!/\/emby$/i.test(this.base)) this.base += '/emby';
    this.headers = { 'X-Emby-Token': opts.apiKey };
  }

  /** GET a list from `path`, or from `oldPath` on servers that do not have `path` yet. */
  async list(path, oldPath) {
    let res;
    try {
      res = await this.call(path);
    } catch (err) {
      if (err.status !== 404) throw err;
      res = await this.call(oldPath);
    }
    return Array.isArray(res) ? res : res?.Items ?? [];
  }

  libraries() {
    return this.list('/Library/VirtualFolders/Query', '/Library/VirtualFolders');
  }

  users() {
    return this.list('/Users/Query', '/Users');
  }

  async createLibrary(dir, name) {
    const path = this.jfPath(dir);
    await this.call('/Library/VirtualFolders', {
      method: 'POST',
      body: {
        Name: name,
        CollectionType: 'movies',
        RefreshLibrary: false,
        Paths: [path],
        LibraryOptions: {
          PathInfos: [{ Path: path }],
          EnableRealtimeMonitor: true,
          EnablePhotos: false,
          ImportCollections: false,
          // Never read still-downloading files for chapter images or intro detection.
          EnableChapterImageExtraction: false, ExtractChapterImagesDuringLibraryScan: false,
          EnableMarkerDetection: false, EnableMarkerDetectionDuringLibraryScan: false,
        },
      },
    });
    this.forgetLibraries();
    return this.libraryFor(dir);
  }

  // Headstarr asks for a rescan of its library itself, so a library made by hand is left as it is.
  async ensureRealtimeMonitor() { return false; }

  // Renaming a library through its item is a Jellyfin trick nobody has tried on Emby.
  async setLibraryDisplayName() { return false; }

  async viewName() { return null; }

  // Works around a Jellyfin problem; not known to happen in Emby.
  async repairUserData() { return 0; }

  async refreshItem(id, { replaceMetadata = false } = {}) {
    const mode = replaceMetadata ? 'FullRefresh&ReplaceAllMetadata=true' : 'Default';
    // Unlike Jellyfin, Emby wants a body here.
    await this.call(`/Items/${id}/Refresh?Recursive=true&MetadataRefreshMode=${mode}&ImageRefreshMode=Default`, { method: 'POST', body: {} });
  }

  async movieByTmdb(tmdbId, excludeDir) {
    const res = await this.call(`/Items?Recursive=true&IncludeItemTypes=Movie&AnyProviderIdEquals=tmdb.${tmdbId}&Fields=Path,ProviderIds`);
    const exclude = excludeDir && this.jfPath(excludeDir);
    return (res?.Items ?? []).filter((i) => hasProviderId(i, 'Tmdb', tmdbId) && !under(i.Path, exclude));
  }

  async episodeByTvdb(seriesTvdbId, season, episode, excludeDir) {
    const sr = await this.call(`/Items?Recursive=true&IncludeItemTypes=Series&AnyProviderIdEquals=tvdb.${seriesTvdbId}&Fields=Path,ProviderIds`);
    const exclude = excludeDir && this.jfPath(excludeDir);
    for (const s of sr?.Items ?? []) {
      if (!hasProviderId(s, 'Tvdb', seriesTvdbId) || under(s.Path, exclude)) continue;
      const eps = await this.call(`/Items?Recursive=true&ParentId=${s.Id}&IncludeItemTypes=Episode&Fields=Path`);
      const hit = (eps?.Items ?? []).find((e) => e.IndexNumber === episode && e.ParentIndexNumber === season);
      if (hit) return hit;
    }
    return null;
  }

  /** Copy resume position / played state for every user from one item to another. */
  async copyUserData(fromId, toId) {
    let copied = 0;
    for (const u of await this.users()) {
      // A user without access to one of the libraries gets an error here: nothing to copy.
      const from = await this.call(`/Users/${u.Id}/Items/${fromId}`).catch(() => null);
      const d = from?.UserData;
      if (!d || (!d.PlaybackPositionTicks && !d.Played)) continue;
      const to = await this.call(`/Users/${u.Id}/Items/${toId}`).catch(() => null);
      if (!to) continue;
      try {
        await this.call(`/Users/${u.Id}/Items/${toId}/UserData`, {
          method: 'POST',
          // Start from what the target has, so a favourite or rating set there is not cleared.
          body: { ...to.UserData, PlaybackPositionTicks: d.PlaybackPositionTicks, Played: d.Played, LastPlayedDate: d.LastPlayedDate, PlayCount: d.PlayCount },
        });
        copied++;
      } catch (err) {
        // Losing a watch position is better than never finishing the hand-over.
        log.warn('could not copy the watch position in Emby', err);
      }
    }
    return copied;
  }
}
