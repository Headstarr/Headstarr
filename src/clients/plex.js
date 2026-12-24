import { log } from '../log.js';
import { JellyfinClient, normPath, under } from './jellyfin.js';

const TYPE = { movie: 1, show: 2, episode: 4 };
const LIBRARY = {
  movie: { agent: 'tv.plex.agents.movie', scanner: 'Plex Movie' },
  show: { agent: 'tv.plex.agents.series', scanner: 'Plex TV Series' },
};
const LIBRARY_KEY = 'com.plexapp.plugins.library';

const metadata = (res) => res?.MediaContainer?.Metadata ?? [];
const files = (item) => (item.Media ?? []).flatMap((m) => (m.Part ?? []).map((p) => p.file));
/** The engine knows items by Id, as in Jellyfin. */
const asItem = (item) => (item ? { Id: String(item.ratingKey), guid: item.guid, title: item.title, year: item.year, season: item.parentIndex, episode: item.index, show: item.grandparentTitle } : null);
const matched = (guid) => /^plex:\/\//.test(guid ?? '');
const hasGuid = (item, id) => (item.Guid ?? []).some((g) => g.id === id);
const same = (a, b) => !!a && String(a).toLowerCase() === String(b ?? '').toLowerCase();

/**
 * Plex API (experimental). Plex does not play .strm files, so early entries are files on a virtual
 * drive (see "drive" in relay.js) instead, and Plex scans that drive. It works with the account the
 * token belongs to; titles Plex recognises share their watch position between libraries anyway.
 */
export class PlexClient extends JellyfinClient {
  serverName = 'Plex';

  constructor({ url, apiKey, scanDelayMs = 8000 }) {
    super({ url, apiKey });
    this.headers = {
      Accept: 'application/json', 'X-Plex-Token': apiKey,
      'X-Plex-Product': 'Headstarr', 'X-Plex-Client-Identifier': 'headstarr',
    };
    // The drive shows a change a few seconds late (rclone's --dir-cache-time), so scan after that.
    this.scanDelayMs = scanDelayMs;
    this.scans = new Map();
  }

  // Plex is asked to scan its (small) library instead; see refreshItem.
  async notifyPaths() {}

  async libraries() {
    const res = await this.call('/library/sections');
    return (res?.MediaContainer?.Directory ?? []).map((d) => ({
      ItemId: String(d.key), Name: d.title, Locations: (d.Location ?? []).map((l) => l.path),
    }));
  }

  /** Create a library for one folder of the drive: kind is 'movie' or 'show'. */
  async createLibrary(dir, name, kind = 'movie') {
    const { agent, scanner } = LIBRARY[kind];
    const q = new URLSearchParams({ name, type: kind, agent, scanner, language: 'en-US', location: dir, 'prefs[enableBIFGeneration]': '0' });
    await this.call(`/library/sections?${q}`, { method: 'POST' });
    this.forgetLibraries();
    const lib = await this.libraryFor(dir);
    if (lib) await this.keepFromReadingFiles(lib.id, agent).catch((e) => log.warn(`could not change the settings of the Plex library "${name}"; turn off preview thumbnails and intro, credits and ad detection yourself`, e));
    return lib;
  }

  /** Turn off what makes Plex read whole files (preview thumbnails; intro, credits and ad detection). */
  async keepFromReadingFiles(id, agent) {
    const res = await this.call(`/library/sections/${id}/prefs`);
    // Some are switches, some a choice where 0 is "disabled" (ad detection).
    const on = (res?.MediaContainer?.Setting ?? []).filter((s) => ['bool', 'int'].includes(s.type) && /BIF|Marker|ChapterThumb/i.test(s.id) && ![false, 0, '0', 'false'].includes(s.value));
    if (!on.length) return;
    const q = new URLSearchParams({ agent, ...Object.fromEntries(on.map((s) => [`prefs[${s.id}]`, '0'])) });
    await this.call(`/library/sections/${id}?${q}`, { method: 'PUT' });
  }

  async ensureRealtimeMonitor() { return false; }

  async setLibraryDisplayName() { return false; }

  async viewName() { return null; }

  // Works around a Jellyfin problem.
  async repairUserData() { return 0; }

  /** Scan a library once the drive has caught up. Asking again meanwhile starts the wait over. */
  async refreshItem(id) {
    clearTimeout(this.scans.get(id));
    const timer = setTimeout(() => {
      this.scans.delete(id);
      this.call(`/library/sections/${id}/refresh`).catch((e) => log.warn('Plex refresh failed', e));
    }, this.scanDelayMs);
    timer.unref();
    this.scans.set(id, timer);
  }

  async itemByPath(path, parentId) {
    const want = normPath(path);
    for (const type of [TYPE.movie, TYPE.episode]) {
      // A library answers only for its own kind; the other one is an error or empty.
      const res = await this.call(`/library/sections/${parentId}/all?type=${type}`).catch((e) => {
        if (e.status === 400 || e.status === 404) return null;
        throw e;
      });
      const hit = metadata(res).find((i) => files(i).some((f) => normPath(f) === want));
      if (hit) return asItem(hit);
    }
    return null;
  }

  /** Is someone watching this item right now? (Paused counts.) */
  async isPlaying(id) {
    return metadata(await this.call('/status/sessions')).some((s) => String(s.ratingKey) === String(id));
  }

  /** Items outside the drive that are the same title as the early entry `early`. */
  async sameTitle(type, early, excludeDir) {
    if (!matched(early?.guid)) return [];
    const res = await this.call(`/library/all?type=${type}&guid=${encodeURIComponent(early.guid)}`);
    return metadata(res).filter((i) => i.guid === early.guid && !files(i).some((f) => under(f, excludeDir)));
  }

  async movieByTmdb(tmdbId, excludeDir, early = null) {
    const direct = await this.sameTitle(TYPE.movie, early, excludeDir);
    if (direct.length) return direct.map(asItem);
    // Not recognised by Plex: look among the newest movies for the id, or for the same title and year.
    const res = await this.call('/library/all?type=1&includeGuids=1&sort=addedAt:desc&X-Plex-Container-Start=0&X-Plex-Container-Size=200');
    return metadata(res)
      .filter((i) => !files(i).some((f) => under(f, excludeDir)))
      .filter((i) => hasGuid(i, `tmdb://${tmdbId}`) || (!matched(i.guid) && same(early?.title, i.title) && early.year === i.year))
      .map(asItem);
  }

  async episodeByTvdb(seriesTvdbId, season, episode, excludeDir, early = null) {
    const [direct] = await this.sameTitle(TYPE.episode, early, excludeDir);
    if (direct) return asItem(direct);
    const res = await this.call('/library/all?type=2&includeGuids=1');
    for (const show of metadata(res)) {
      if (!hasGuid(show, `tvdb://${seriesTvdbId}`) && (matched(show.guid) || !same(early?.show, show.title))) continue;
      const eps = await this.call(`/library/metadata/${show.ratingKey}/allLeaves`);
      const hit = metadata(eps).find((e) => e.parentIndex === season && e.index === episode && !files(e).some((f) => under(f, excludeDir)));
      if (hit) return asItem(hit);
    }
    return null;
  }

  /** Copy the watch position of the account the token belongs to. */
  async copyUserData(fromId, toId) {
    const get = async (id) => metadata(await this.call(`/library/metadata/${id}`))[0];
    try {
      const [from, to] = await Promise.all([get(fromId), get(toId)]);
      if (!from || !to || (!from.viewOffset && !from.viewCount)) return 0;
      // The same title in two libraries: Plex keeps one position for both.
      if (matched(from.guid) && from.guid === to.guid) return 1;
      if ((to.lastViewedAt ?? 0) > (from.lastViewedAt ?? 0)) return 0;
      if (from.viewCount && !to.viewCount) await this.call(`/:/scrobble?key=${toId}&identifier=${LIBRARY_KEY}`);
      if (from.viewOffset) await this.call(`/:/progress?key=${toId}&identifier=${LIBRARY_KEY}&time=${from.viewOffset}&state=stopped`);
      return 1;
    } catch (err) {
      // Losing a watch position is better than never finishing the hand-over.
      log.warn('could not copy the watch position in Plex', err);
      return 0;
    }
  }
}
