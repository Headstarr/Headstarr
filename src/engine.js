import { readFile, writeFile, rename } from 'node:fs/promises';
import { basename, dirname, extname } from 'node:path';
import { log } from './log.js';
import { renderStatusPage } from './ui.js';
import { contiguousPrefix, hasRange, readiness, SpeedTracker, tailReady } from './planner.js';
import { DRIVE_DIRS, driveJoin, drivePath, newSecret, onDrive, placeholderPath, placeholderRootFor, relayUrl, removePlaceholder, singleLibrary, tokenFor, writeEpisodeExtras, writePlaceholder } from './placeholders.js';

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error('aborted'));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
});

const RETIRED_KEEP_MS = 6 * 3600 * 1000;      // keep serving a finished placeholder this long
const FINALIZE_GRACE_MS = 30 * 60 * 1000;      // wait this long for Jellyfin to show the real item
const MAX_WAIT_MS = 15 * 60 * 1000;            // give up on a stalled read after this long
// On a drive (Plex), a read this far past the download is refused; closer ones wait.
const SKIP_WAIT_BYTES = 32 * 1048576;
const SKIP_WAIT_SECONDS = 30;
const LIBRARY_RETRY_MS = 5 * 60 * 1000;

export class Engine {
  constructor(cfg, { dl, arrs, jellyfin }) {
    this.cfg = cfg;
    this.dl = dl;
    this.arrs = arrs;
    this.jf = jellyfin;
    this.server = jellyfin?.serverName ?? 'Jellyfin';
    this.drive = onDrive(cfg);
    this.speed = new SpeedTracker(cfg.policy.speedWindowSeconds);
    this.state = { entries: {}, earlyImported: {} };
    this.retired = new Map();       // token -> { name, size, path, until }
    this.torrents = new Map();      // hash -> latest torrent info
    this.pieceSizes = new Map();
    this.layout = new Map();        // hash -> files
    this.pieceCache = new Map();    // hash -> { at, states, pending }
    this.status = [];
    this.lastTick = null;
  }

  // ---------- state ----------
  async load() {
    try {
      this.state = JSON.parse(await readFile(this.cfg.stateFile, 'utf8'));
      this.state.entries ??= {};
      this.state.earlyImported ??= {};
      log.info(`state: ${Object.keys(this.state.entries).length} active placeholder(s)`);
    } catch { /* first run */ }
    // After a switch to or from Plex, early entries of the other kind cannot be shown any more.
    for (const e of Object.values(this.state.entries)) if (!!e.drivePath !== this.drive) delete this.state.entries[e.token];
    if (!this.state.secret) {
      this.state.secret = newSecret();
      await this.save();
    }
  }

  /** The active entry for one file of a torrent (entries made by older versions keep their link). */
  entryFor(hash, fileIndex) {
    return Object.values(this.state.entries).find((e) => e.hash === hash && e.fileIndex === fileIndex) ?? null;
  }

  async save() {
    const tmp = this.cfg.stateFile + '.tmp';
    await writeFile(tmp, JSON.stringify(this.state, null, 2));
    await rename(tmp, this.cfg.stateFile);
  }

  // ---------- piece states (shared by the planner and the relay) ----------
  async pieces(hash, maxAgeMs = 1500) {
    const c = this.pieceCache.get(hash);
    if (c?.states && Date.now() - c.at < maxAgeMs) return c.states;
    if (c?.pending) return c.pending;
    const pending = this.dl.pieceStates(hash).then((states) => {
      this.pieceCache.set(hash, { at: Date.now(), states });
      return states;
    }).finally(() => { const x = this.pieceCache.get(hash); if (x) delete x.pending; });
    this.pieceCache.set(hash, { ...(c ?? {}), pending });
    return pending;
  }

  // ---------- relay lookup ----------
  async lookup(token) {
    const e = this.state.entries[token];
    if (!e) {
      const r = this.retired.get(token);
      if (!r || r.until < Date.now()) return null;
      return { name: r.name, size: r.size, modified: r.drivePath && r.modified, path: async () => r.path, waitFor: async () => {} };
    }
    const file = { offset: e.offset, size: e.size };
    return {
      ...(e.drivePath ? { modified: e.createdAt, tooFar: (start) => this.tooFar(e, start) } : {}),
      name: e.fileName,
      size: e.size,
      path: async () => {
        const t = this.torrents.get(e.hash);
        return t ? this.dl.filePath(t, { name: e.fileName }) : e.heldPath ?? null;
      },
      waitFor: async (start, len, signal) => {
        const deadline = Date.now() + MAX_WAIT_MS;
        for (;;) {
          if (signal?.aborted) throw new Error('aborted');
          if (this.isFinished(e)) return;
          const states = await this.pieces(e.hash);
          if (hasRange(file, e.pieceSize, states, start, len)) return;
          if (Date.now() > deadline) throw new Error('download did not reach this point in time');
          await sleep(1000, signal);
        }
      },
    };
  }

  /** All there: the download is complete, or it was imported and the download client has let go of it. */
  isFinished(e) {
    const t = this.torrents.get(e.hash);
    return t ? t.complete : !!e.heldPath;
  }

  /** Is this position of the file too far past the download to wait for? */
  async tooFar(e, start) {
    if (this.isFinished(e)) return false;
    const file = { offset: e.offset, size: e.size };
    const states = await this.pieces(e.hash);
    if (hasRange(file, e.pieceSize, states, start, 1)) return false;
    const wait = Math.max(SKIP_WAIT_BYTES, e.runtimeSec ? (e.size / e.runtimeSec) * SKIP_WAIT_SECONDS : 0);
    return start - contiguousPrefix(file, e.pieceSize, states) > wait;
  }

  // ---------- the drive (Plex) ----------
  /** The secret part of the drive's address. */
  get driveToken() {
    return tokenFor('drive', 0, this.state.secret);
  }

  /** What is at `path` on the drive ('' is the top; folders end in '/'): { dir }, { file } or null. */
  async driveLookup(path) {
    const active = Object.values(this.state.entries).filter((e) => e.drivePath);
    if (path && !path.endsWith('/')) {
      // A finished file is no longer listed, but whoever is still reading it may go on.
      const token = active.find((e) => e.drivePath === path)?.token ?? [...this.retired].find(([, r]) => r.drivePath === path)?.[0];
      const file = token && await this.lookup(token);
      return file ? { file } : null;
    }
    const names = new Set(path ? [] : Object.values(DRIVE_DIRS).map((d) => `${d}/`));
    for (const e of active) {
      if (!e.drivePath.startsWith(path)) continue;
      const [name, ...rest] = e.drivePath.slice(path.length).split('/');
      names.add(rest.length ? `${name}/` : name);
    }
    if (!names.size && !Object.values(DRIVE_DIRS).includes(path.slice(0, -1))) return null;
    return { dir: [...names] };
  }

  /** Make the Plex libraries for the drive when they are missing (needs the drive to be mounted). */
  async ensureDriveLibraries() {
    if (!this.drive || !this.cfg.jellyfin.libraryName || Date.now() < (this.librariesNextTry ?? 0)) return;
    for (const [type, kind, plexKind, label] of [['radarr', 'movie', 'movie', 'Movies'], ['sonarr', 'episode', 'show', 'TV']]) {
      if (!this.arrs.some((a) => a.type === type)) continue;
      const dir = placeholderRootFor(this.cfg, kind);
      try {
        if (await this.jf.libraryFor(dir)) continue;
        const name = `${this.cfg.jellyfin.libraryName} ${label}`;
        await this.jf.createLibrary(dir, name, plexKind);
        log.info(`created ${this.server} library "${name}" for ${dir}`);
      } catch (err) {
        log.warn(`could not set up the ${this.server} library for ${dir}; is the drive mounted where ${this.server} can see it?`, err);
      }
    }
    this.librariesNextTry = Date.now() + LIBRARY_RETRY_MS;
  }

  // ---------- main loop ----------
  async tick() {
    await this.ensureDriveLibraries();
    const status = [];
    const seen = new Map();
    let complete = true; // only trust "torrent is gone" if every category was read
    for (const arr of this.arrs) {
      let queue, torrents;
      try {
        [queue, torrents] = await Promise.all([arr.queueByHash(), this.dl.torrents(arr.category)]);
      } catch (e) {
        log.warn(`${arr.name}: could not read queue/torrents`, e);
        complete = false;
        continue;
      }
      for (const t of torrents) seen.set(t.hash, t);
      for (const t of torrents) {
        this.torrents.set(t.hash, t);
        const media = queue.get(t.hash);
        if (!media) continue; // not managed by this arr (or already imported)
        try {
          status.push(await this.handleTorrent(arr, t, media));
          await this.finishPack(arr, t, media);
        } catch (e) {
          log.warn(`"${t.name}": ${e.message}`);
          status.push({ title: t.name, note: `error: ${e.message}` });
        }
      }
    }
    if (complete) {
      this.torrents = seen;
      for (const h of [...this.speed.samples.keys()]) if (!seen.has(h)) { this.speed.forget(h); this.pieceSizes.delete(h); this.pieceCache.delete(h); }
    }
    await this.finalize();
    await this.repairPositions();
    await this.updateLibraryName();
    this.status = status;
    this.lastTick = new Date();
  }

  /**
   * Season packs imported early: Sonarr cannot link those imports to the download (see
   * ArrClient.importFile), so when the pack finishes it reports every file as "already imported"
   * and keeps the download in its queue with a warning, never letting it go. Once that is the only
   * thing it reports, take the download off Sonarr's queue; it keeps seeding in the download client.
   */
  async finishPack(arr, t, media) {
    if (media.kind !== 'episode' || !t.complete || media.trackedState !== 'importBlocked') return false;
    if (!Object.keys(this.state.earlyImported).some((k) => k.startsWith(`${t.hash}:`))) return false;
    const msgs = media.statusMessages ?? [];
    if (!msgs.length || !msgs.every((m) => /already imported/i.test(m))) return false;
    await arr.removeFromQueue(media.queueIds);
    log.info(`${media.series.title}: pack finished and its episodes were already imported early; removed it from ${arr.name}'s queue (it keeps seeding in the download client)`);
    return true;
  }

  isVideo(f) {
    const p = this.cfg.policy;
    return p.videoExtensions.includes(extname(f.name).toLowerCase()) &&
      f.size >= p.minVideoMB * 1048576 && !/(^|[\\/._ -])sample([\\/._ -]|$)/i.test(f.name);
  }

  async handleTorrent(arr, t, media) {
    const p = this.cfg.policy;
    this.speed.add(t.hash, t.progress * t.size);
    const speed = this.speed.speed(t.hash, p.minSpeedSamples);
    if (!t.complete) await this.dl.ensureOrdering(t);

    if (!this.pieceSizes.has(t.hash)) this.pieceSizes.set(t.hash, await this.dl.pieceSize(t.hash));
    const pieceSize = this.pieceSizes.get(t.hash);
    const files = (await this.dl.files(t.hash, pieceSize)).filter((f) => this.isVideo(f));
    this.layout.set(t.hash, files);
    const states = t.complete ? [] : await this.pieces(t.hash, 0);

    const title = media.kind === 'movie' ? `${media.title}${media.year ? ` (${media.year})` : ''}` : media.series.title;
    const left = t.size * (1 - t.progress);
    const row = {
      title, arr: arr.name, progress: t.progress, speed, size: t.size,
      etaSec: speed > 0 && left > 0 ? left / speed : null,
      quality: media.kind === 'movie' ? media.quality : null,
      files: [],
    };

    const targets = media.kind === 'movie'
      ? files.sort((a, b) => b.size - a.size).slice(0, 1)
      : files;

    for (const f of targets) {
      const token = this.entryFor(t.hash, f.index)?.token ?? tokenFor(t.hash, f.index, this.state.secret);
      let fileMedia = media;
      let runtimeMin = media.runtime || p.fallbackMovieMinutes;
      if (media.kind === 'episode') {
        const eps = await arr.parseEpisodes(basename(f.name));
        if (!eps.length) { row.files.push({ name: basename(f.name), note: 'could not tell which episode this is' }); continue; }
        fileMedia = { ...media, fileEpisodes: eps };
        runtimeMin = (eps.reduce((s, e) => s + (e.runtime || 0), 0)) || media.series.runtime || p.fallbackEpisodeMinutes;
      }
      const label = media.kind === 'movie' ? basename(f.name) : fileMedia.fileEpisodes.map((e) => `S${String(e.season).padStart(2, '0')}E${String(e.episode).padStart(2, '0')}`).join('+');

      // Season packs: hand finished episodes to Sonarr straight away.
      const key = `${t.hash}:${f.index}`;
      if (media.kind === 'episode' && f.progress >= 1 && !t.complete && files.length > 1 && p.earlyImportPacks) {
        if (!this.state.earlyImported[key]) {
          const path = await this.dl.filePath(t, f);
          if (path) {
            const r = await arr.importFile(dirname(path), path, media.seriesId);
            if (r.ok) {
              this.state.earlyImported[key] = new Date().toISOString();
              await this.save();
              log.info(`early import: ${media.series.title} ${r.episodes.join(', ')} (pack still downloading)`);
            } else {
              log.debug(`early import skipped for ${label}: ${r.reason}`);
            }
          }
        }
        row.files.push({ name: label, note: this.state.earlyImported[key] ? 'imported (finished early)' : 'finished, importing' });
        continue;
      }

      if (this.state.entries[token]) {
        row.files.push({ name: label, note: 'playable now', placeholder: true });
        continue;
      }
      if (t.complete || f.progress >= 1) {
        row.files.push({ name: label, note: 'downloaded, waiting for import' });
        continue;
      }

      const decision = readiness({
        fileSize: f.size,
        prefix: contiguousPrefix(f, pieceSize, states),
        tailOk: tailReady(f, pieceSize, states),
        speed,
        runtimeSec: runtimeMin * 60,
        complete: false,
        policy: p,
      });
      if (!decision.ready) {
        row.files.push({ name: label, note: decision.reason, etaSec: decision.etaSec });
        continue;
      }

      const onDrivePath = this.drive ? drivePath(fileMedia, f.name) : null;
      const phPath = onDrivePath ? driveJoin(this.cfg.jellyfin.drive, onDrivePath) : placeholderPath(this.cfg, fileMedia, f.name);
      if (!phPath) { row.files.push({ name: label, note: 'no placeholder location configured' }); continue; }
      if (fileMedia.kind === 'episode' && singleLibrary(this.cfg)) await writeEpisodeExtras(phPath, fileMedia);
      if (!this.drive) await writePlaceholder(phPath, relayUrl(this.cfg, token, f.name));
      this.state.entries[token] = {
        token, hash: t.hash, fileIndex: f.index, fileName: f.name, size: f.size, offset: f.offset, pieceSize,
        arr: arr.name, media: fileMedia, placeholder: phPath, createdAt: new Date().toISOString(),
        ...(this.drive ? { drivePath: onDrivePath, runtimeSec: runtimeMin * 60 } : {}),
      };
      await this.save();
      log.info(`playable early: ${title} ${media.kind === 'episode' ? label : ''} (${decision.reason})`);
      if (this.cfg.jellyfin.notifyScan) {
        await this.jf.notifyPaths([dirname(phPath)], 'Created').catch((e) => log.warn(`${this.server} notify failed`, e));
        // Path notifications are often ignored; the placeholder library is tiny, so just rescan it.
        const libId = await this.jf.libraryIdFor(placeholderRootFor(this.cfg, fileMedia.kind)).catch(() => null);
        if (libId) await this.jf.refreshItem(libId).catch((e) => log.warn(`${this.server} refresh failed`, e));
      }
      row.files.push({ name: label, note: 'playable now', placeholder: true });
    }
    return row;
  }

  placeholderRoot(e) {
    return placeholderRootFor(this.cfg, e.media.kind);
  }

  async placeholderItem(e) {
    const libId = await this.jf.libraryIdFor(this.placeholderRoot(e));
    if (!libId) return null;
    return this.jf.itemByPath(e.placeholder, libId);
  }

  // ---------- hand-over when the real file is in the library ----------
  async finalize() {
    for (const e of Object.values(this.state.entries)) {
      try {
        // Jellyfin sometimes ignores path notifications; if the entry has not shown up after a
        // minute, refresh the placeholder library once.
        if (!e.seenInJellyfin) {
          const item = await this.placeholderItem(e).catch(() => null);
          if (item) {
            e.seenInJellyfin = new Date().toISOString();
            e.itemId = item.Id;
            await this.save();
            // Jellyfin's first pass over a new folder can miss the .nfo; re-read it once.
            if (e.media.kind === 'episode' && singleLibrary(this.cfg)) await this.jf.refreshItem(item.Id, { replaceMetadata: true }).catch(() => {});
          } else if (!e.refreshRequested && Date.now() - Date.parse(e.createdAt) > 60000) {
            const libId = await this.jf.libraryIdFor(this.placeholderRoot(e));
            if (libId) {
              await this.jf.refreshItem(libId);
              log.info(`${this.server} had not picked up ${basename(e.placeholder)}; refreshing the library`);
            } else {
              log.warn(`no ${this.server} library contains ${this.placeholderRoot(e)} - add one (see README)`);
            }
            e.refreshRequested = true;
            await this.save();
          }
        }
        if (e.seenInJellyfin && !e.itemId) { // made by a version that did not keep this
          e.itemId = (await this.placeholderItem(e).catch(() => null))?.Id;
          if (e.itemId) await this.save();
        }
        const arr = this.arrs.find((a) => a.name === e.arr);
        if (!arr) continue;
        const has = e.media.kind === 'movie'
          ? [await arr.movieHasFile(e.media.movieId)]
          : await Promise.all(e.media.fileEpisodes.map((x) => arr.episodeHasFile(x.id)));
        if (has.some((x) => x === null)) {
          // Removed from Radarr/Sonarr (request cancelled or deleted): nothing will ever be imported.
          // The download itself is left alone - deleting it is the owner's call.
          log.info(`removed from ${arr.name}, taking it out of the library: ${e.placeholder}`);
          await this.retire(e, null);
          continue;
        }
        const imported = has.every(Boolean);
        const inClient = this.torrents.has(e.hash);
        if (!imported) {
          if (!inClient && Date.now() - Date.parse(e.createdAt) > 10 * 60 * 1000) {
            log.info(`download gone without import, removing placeholder: ${e.placeholder}`);
            await this.retire(e, null);
          }
          continue;
        }
        const rootDir = this.placeholderRoot(e);
        e.importedAt ??= new Date().toISOString();
        const ph = await this.placeholderItem(e).catch((err) => {
          if (this.drive) throw err; // not knowing whether someone is watching: try again later
          return null;
        });
        // Downloads finish before the viewer does. In Plex the entry being watched is a library item
        // with a file of its own, so leave both alone until they are done.
        if (ph && await this.jf.isPlaying?.(ph.Id)) {
          if (!e.held) log.info(`imported, but someone is watching ${basename(e.placeholder)}; keeping the early entry until they stop`);
          if (!e.held) {
            // The download client may remove the torrent while they are still watching.
            const held = this.torrents.get(e.hash);
            if (held) e.heldPath = await this.dl.filePath(held, { name: e.fileName });
            e.held = true;
            await this.save();
          }
          continue;
        }
        const real = e.media.kind === 'movie'
          ? (await this.jf.movieByTmdb(e.media.tmdbId, rootDir, ph))[0]
          : await this.jf.episodeByTvdb(e.media.series.tvdbId, e.media.fileEpisodes[0].season, e.media.fileEpisodes[0].episode, rootDir, ph);
        if (!real && Date.now() - Date.parse(e.importedAt) < FINALIZE_GRACE_MS) continue; // wait for Jellyfin to scan
        let copied = 0;
        if (real && ph) copied = await this.jf.copyUserData(ph.Id, real.Id);
        log.info(`finished: ${basename(e.placeholder)} -> library${real ? '' : ` (real item not found in ${this.server})`}; progress copied for ${copied} user(s)`);
        const t = this.torrents.get(e.hash);
        await this.retire(e, t ? await this.dl.filePath(t, { name: e.fileName }) : e.heldPath ?? null);
      } catch (err) {
        log.warn(`finalize ${e.placeholder}: ${err.message}`);
      }
    }
    for (const [k, r] of this.retired) if (r.until < Date.now()) this.retired.delete(k);
  }

  /** Keep the watch positions Jellyfin shows for early entries right (see JellyfinClient.repairUserData). */
  async repairPositions() {
    const ids = Object.values(this.state.entries).map((e) => e.itemId).filter(Boolean);
    try {
      const n = await this.jf.repairUserData?.(ids);
      if (n) log.info(`${this.server} showed an old watch position for an early entry; put the current one back (${n})`);
    } catch (err) {
      log.debug(`could not check watch positions: ${err.message}`);
    }
  }

  async retire(e, path) {
    if (path) this.retired.set(e.token, { name: e.fileName, size: e.size, path, drivePath: e.drivePath, modified: e.createdAt, until: Date.now() + RETIRED_KEEP_MS });
    const root = this.placeholderRoot(e);
    if (!e.drivePath) await removePlaceholder(e.placeholder, root);
    delete this.state.entries[e.token];
    await this.save();
    // Jellyfin tends to ignore 'Deleted' notifications; rescanning the (small) placeholder library is reliable.
    if (this.cfg.jellyfin.notifyScan) await this.jf.notifyPaths([dirname(e.placeholder)], 'Deleted').catch(() => {});
    const libId = await this.jf.libraryIdFor(root).catch(() => null);
    if (libId) await this.jf.refreshItem(libId).catch((err) => log.warn(`${this.server} refresh failed`, err));
  }

  // ---------- library name shows how many items are in it, e.g. "Downloading (2)" ----------
  async updateLibraryName() {
    const base = this.cfg.jellyfin.libraryName;
    if (!base || !singleLibrary(this.cfg)) return;
    const dir = this.cfg.placeholders.dir;
    const withCount = this.cfg.jellyfin.showCountInName !== false;
    const want = withCount ? `${base} (${Object.keys(this.state.entries).length})` : base;
    // Re-check when the count changes, and every 5 minutes in case a scan reset the name.
    if (want === this.libraryName && Date.now() - (this.libraryNameCheckedAt ?? 0) < 300000) return;
    try {
      if (!(await this.jf.libraryFor(dir))) {
        await this.jf.createLibrary(dir, base);
        log.info(`created ${this.server} library "${base}" for ${dir}`);
      }
      if (await this.jf.ensureRealtimeMonitor(dir)) log.info(`turned on folder watching for the ${this.server} library at ${dir}`);
      const changed = await this.jf.setLibraryDisplayName(dir, want);
      if (changed) log.info(`${this.server} library now shows as "${want}"`);
      // Jellyfin has been seen to keep showing an old name on home screens although the stored
      // name is right (fixed by a Jellyfin restart). Check what users actually see, on the periodic
      // re-check (not straight after a change, which Jellyfin applies a moment later).
      if (!changed && this.libraryName === want) await this.checkVisibleName(dir, want);
      this.libraryName = want;
      this.libraryNameCheckedAt = Date.now();
    } catch (err) {
      this.jf.forgetLibraries();
      log.warn(`could not update the ${this.server} library name`, err);
    }
  }

  async checkVisibleName(dir, want) {
    const seen = await this.jf.viewName?.(dir).catch(() => null);
    if (!seen || seen === want) {
      if (this.staleName) log.info(`${this.server} now shows the library as "${want}" again`);
      this.staleName = null;
      return;
    }
    if (this.staleName?.seen !== seen) {
      this.staleName = { seen, want, since: new Date() };
      log.warn(`Jellyfin home screens still show "${seen}" instead of "${want}". This is a Jellyfin display cache; restarting Jellyfin fixes it. Set jellyfin.showCountInName to false to avoid it.`);
    }
  }

  // ---------- status page ----------
  renderStatus() {
    return renderStatusPage({
      rows: this.status,
      playable: Object.keys(this.state.entries).length,
      updated: this.lastTick,
      staleName: this.staleName,
      server: this.server,
    });
  }
}
