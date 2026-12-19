import { request } from '../http.js';
import { mapPath } from '../paths.js';

/** Radarr / Sonarr v3 API: only the calls Headstarr needs. */
export class ArrClient {
  constructor({ name, type, url, apiKey, category, pathMappings = [] }) {
    this.name = name ?? type;
    this.type = type;
    this.base = url.replace(/\/+$/, '') + '/api/v3';
    this.apiKey = apiKey;
    this.category = category;
    // Headstarr's paths -> the same folders as this Radarr/Sonarr sees them.
    this.pathMappings = pathMappings;
    this.parseCache = new Map();
  }

  get(path, opts) {
    return request(`${this.base}/${path}`, { headers: { 'X-Api-Key': this.apiKey }, timeoutMs: 60000, ...opts });
  }

  post(path, body) {
    return request(`${this.base}/${path}`, { method: 'POST', headers: { 'X-Api-Key': this.apiKey }, body, timeoutMs: 60000 });
  }

  /**
   * Queue grouped by download hash (lower-case).
   * Radarr: { kind:'movie', movie:{...} }. Sonarr: { kind:'episode', series:{...}, episodes:[...] }.
   */
  async queueByHash() {
    const map = new Map();
    const extra = this.type === 'radarr' ? 'includeMovie=true' : 'includeSeries=true&includeEpisode=true';
    for (let page = 1; page < 50; page++) {
      const res = await this.get(`queue?page=${page}&pageSize=200&${extra}`);
      for (const r of res?.records ?? []) {
        if (!r.downloadId) continue;
        const hash = r.downloadId.toLowerCase();
        if (this.type === 'radarr') {
          const m = r.movie ?? {};
          map.set(hash, {
            kind: 'movie', arr: this.name, movieId: r.movieId,
            title: m.title ?? r.title, year: m.year, tmdbId: m.tmdbId, runtime: m.runtime,
            quality: r.quality?.quality?.name,
          });
        } else {
          const entry = map.get(hash) ?? {
            kind: 'episode', arr: this.name, seriesId: r.seriesId,
            series: {
              title: r.series?.title, year: r.series?.year, tvdbId: r.series?.tvdbId, runtime: r.series?.runtime,
              posterUrl: (r.series?.images ?? []).find((i) => i.coverType === 'poster')?.remoteUrl ?? null,
            },
            episodes: [],
            queueIds: [],
            trackedState: r.trackedDownloadState,
            statusMessages: [],
          };
          if (r.episode) entry.episodes.push({ id: r.episode.id, season: r.episode.seasonNumber, episode: r.episode.episodeNumber, runtime: r.episode.runtime, title: r.episode.title });
          entry.queueIds.push(r.id);
          for (const s of r.statusMessages ?? []) entry.statusMessages.push(...(s.messages ?? []));
          map.set(hash, entry);
        }
      }
      if (!res || page * res.pageSize >= res.totalRecords) break;
    }
    return map;
  }

  /** Sonarr: which episode(s) a file name is. Cached. */
  async parseEpisodes(fileName) {
    if (this.parseCache.has(fileName)) return this.parseCache.get(fileName);
    const res = await this.get(`parse?title=${encodeURIComponent(fileName)}`);
    const eps = (res?.episodes ?? []).map((e) => ({ id: e.id, season: e.seasonNumber, episode: e.episodeNumber, runtime: e.runtime, title: e.title, overview: e.overview, airDate: e.airDate, hasFile: e.hasFile }));
    this.parseCache.set(fileName, eps);
    return eps;
  }

  // true / false, or null when the movie/episode no longer exists here (e.g. the request was
  // cancelled and the item deleted from Radarr/Sonarr).
  async movieHasFile(movieId) {
    const m = await this.getOrNull(`movie/${movieId}`);
    return m === null ? null : !!m?.hasFile;
  }

  async episodeHasFile(episodeId) {
    const e = await this.getOrNull(`episode/${episodeId}`);
    return e === null ? null : !!e?.hasFile;
  }

  /**
   * Take a download off the arr's queue without touching it in the download client (it keeps
   * seeding there) and without blocklisting the release.
   */
  async removeFromQueue(ids) {
    return request(`${this.base}/queue/bulk?removeFromClient=false&blocklist=false&skipRedownload=true`, {
      method: 'DELETE', headers: { 'X-Api-Key': this.apiKey }, body: { ids }, timeoutMs: 60000,
    });
  }

  async getOrNull(path) {
    try {
      return await this.get(path);
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /**
   * Sonarr: import one finished file from a still-downloading pack (paths as Headstarr sees them).
   * The download id is deliberately NOT sent: Sonarr only fills in a download's import details once
   * the whole torrent has finished, and both the manual-import lookup and the import command fail
   * with a NullReferenceException (HTTP 500) when given the id of a download still in progress.
   * Without it Sonarr matches the file by name, so the match is checked against the expected series.
   */
  async importFile(localFolder, localPath, seriesId) {
    const folder = mapPath(localFolder, this.pathMappings);
    const filePath = mapPath(localPath, this.pathMappings);
    const items = await this.get(`manualimport?folder=${encodeURIComponent(folder)}&filterExistingFiles=true`);
    const norm = (p) => String(p ?? '').replace(/\//g, '\\').toLowerCase();
    const item = (items ?? []).find((i) => norm(i.path) === norm(filePath));
    if (!item) return { ok: false, reason: 'not offered by manual import (already imported?)' };
    const blocking = (item.rejections ?? []).filter((r) => r.type === 'permanent');
    if (!item.series || !item.episodes?.length) return { ok: false, reason: 'could not match series/episode' };
    if (seriesId != null && item.series.id !== seriesId) {
      return { ok: false, reason: `matched to "${item.series.title}", not the series that requested it` };
    }
    if (blocking.length) return { ok: false, reason: blocking.map((r) => r.reason).join('; ') };
    await this.post('command', {
      name: 'ManualImport',
      importMode: 'copy', // hardlinks when the arr is set to "use hardlinks instead of copy"
      files: [{
        path: item.path,
        folderName: item.folderName,
        seriesId: item.series.id,
        episodeIds: item.episodes.map((e) => e.id),
        quality: item.quality,
        languages: item.languages,
        releaseGroup: item.releaseGroup,
        indexerFlags: item.indexerFlags ?? 0,
        releaseType: item.releaseType,
      }],
    });
    return { ok: true, episodes: item.episodes.map((e) => `S${pad(e.seasonNumber)}E${pad(e.episodeNumber)}`) };
  }
}

const pad = (n) => String(n).padStart(2, '0');
