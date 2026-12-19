import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../http.js';
import { log } from '../log.js';
import { mapPath } from '../paths.js';

/**
 * qBittorrent WebUI API v2 adapter.
 * Exposes the small surface Headstarr needs: torrents by category, per-file layout,
 * per-piece completion, and in-order download switches.
 */
export class QbittorrentClient {
  constructor({ url, username, password, manageOrdering = true, pathMappings = [] }) {
    this.base = url.replace(/\/+$/, '');
    this.username = username;
    this.password = password;
    this.manageOrdering = manageOrdering;
    // qBittorrent's paths -> the same folders as Headstarr sees them (Docker volume layouts differ).
    this.pathMappings = pathMappings;
    this.cookie = null;
    this.prefs = null;
  }

  async login() {
    const res = await request(`${this.base}/api/v2/auth/login`, {
      method: 'POST',
      headers: { Referer: this.base, Origin: this.base },
      body: new URLSearchParams({ username: this.username, password: this.password }),
      raw: true,
    });
    const text = await res.text();
    const setCookie = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie')].filter(Boolean);
    const sid = setCookie.map((c) => c.split(';')[0]).find((c) => /SID/i.test(c));
    if (!res.ok || !sid || text.trim() === 'Fails.') {
      throw new Error(`qBittorrent login failed (HTTP ${res.status}). Check downloadClient.username/password.`);
    }
    this.cookie = sid;
    log.info('qBittorrent: logged in');
  }

  async call(path, { method = 'GET', form } = {}, retried = false) {
    if (!this.cookie) await this.login();
    try {
      return await request(`${this.base}/api/v2/${path}`, {
        method,
        headers: { Cookie: this.cookie, Referer: this.base },
        body: form ? new URLSearchParams(form) : undefined,
      });
    } catch (e) {
      if ((e.status === 403 || e.status === 401) && !retried) {
        this.cookie = null;
        return this.call(path, { method, form }, true);
      }
      throw e;
    }
  }

  async preferences() {
    if (!this.prefs) this.prefs = await this.call('app/preferences');
    return this.prefs;
  }

  /** Torrents in one category. Hashes are returned lower-case. */
  async torrents(category) {
    const list = await this.call(`torrents/info?category=${encodeURIComponent(category)}`);
    return (list ?? []).map((t) => ({
      hash: t.hash.toLowerCase(),
      name: t.name,
      category: t.category,
      state: t.state,
      progress: t.progress,
      complete: t.progress >= 1 || t.amount_left === 0,
      dlspeed: t.dlspeed,
      size: t.size,
      savePath: t.save_path,
      sequential: !!t.seq_dl,
      firstLast: !!t.f_l_piece_prio,
      seeds: t.num_seeds,
    }));
  }

  /** Files with their byte offset inside the torrent (needed to map bytes to pieces). */
  async files(hash, pieceSize) {
    const files = await this.call(`torrents/files?hash=${hash}`);
    let cumulative = 0;
    return (files ?? []).map((f, i) => {
      const index = f.index ?? i;
      // piece_range lets us correct for hidden padding files (BEP 47) that shift offsets.
      let offset = cumulative;
      if (Array.isArray(f.piece_range) && pieceSize) {
        const first = f.piece_range[0];
        if (Math.floor(offset / pieceSize) !== first) offset = first * pieceSize;
      }
      cumulative = offset + f.size;
      return { index, name: f.name, size: f.size, progress: f.progress, priority: f.priority, offset };
    });
  }

  async pieceSize(hash) {
    const p = await this.call(`torrents/properties?hash=${hash}`);
    return p.piece_size;
  }

  /** Array of 0 (missing), 1 (downloading), 2 (have) per piece. */
  async pieceStates(hash) {
    return (await this.call(`torrents/pieceStates?hash=${hash}`)) ?? [];
  }

  /** Make sure the torrent downloads in order with first/last pieces first. */
  async ensureOrdering(t) {
    if (!this.manageOrdering || t.complete) return;
    if (!t.sequential) {
      await this.call('torrents/toggleSequentialDownload', { method: 'POST', form: { hashes: t.hash } });
      log.info(`qBittorrent: sequential download ON for "${t.name}"`);
    }
    if (!t.firstLast) {
      await this.call('torrents/toggleFirstLastPiecePrio', { method: 'POST', form: { hashes: t.hash } });
      log.info(`qBittorrent: first/last piece priority ON for "${t.name}"`);
    }
  }

  /** Where the bytes of a file currently live on disk, as Headstarr sees it. */
  async filePath(t, file) {
    const prefs = await this.preferences();
    const local = (p) => mapPath(p, this.pathMappings);
    const candidates = [join(local(t.savePath), file.name)];
    if (prefs.temp_path_enabled && prefs.temp_path) candidates.push(join(local(prefs.temp_path), file.name));
    const withExt = candidates.map((c) => c + '.!qB');
    for (const c of [...candidates, ...withExt]) if (existsSync(c)) return c;
    // A missing file can just mean "not created yet"; a missing save folder means the paths differ.
    if (!this.warnedMissing && !existsSync(local(t.savePath))) {
      this.warnedMissing = true;
      log.warn(`qBittorrent saves to "${t.savePath}", but "${local(t.savePath)}" does not exist here. If qBittorrent runs in Docker or on another machine, set downloadClient.pathMappings.`);
    }
    return null;
  }
}
