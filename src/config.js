import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { checkMappings } from './paths.js';
import { DRIVE_DIRS, driveJoin } from './placeholders.js';

const DEFAULTS = {
  logLevel: 'info',
  pollSeconds: 10,
  // Relative paths are relative to the config file's folder.
  stateFile: './headstarr-state.json',
  server: {
    bind: '0.0.0.0',
    port: 8097,
    // Base URL that Jellyfin *and its clients* use to reach the relay (clients may play the link directly).
    publicBaseUrl: 'http://127.0.0.1:8097',
    // Status page at "/": "on" (whole network), "localhost" (this machine only) or "off".
    statusPage: 'on',
    // Optional password for the status page (browser asks; any user name). Playback links never need it.
    statusPassword: '',
  },
  // pathMappings: [{ from: <path as qBittorrent reports it>, to: <same folder as Headstarr sees it> }]
  downloadClient: { type: 'qbittorrent', url: 'http://127.0.0.1:8080', username: '', password: '', manageOrdering: true, pathMappings: [] },
  // Each arr may have pathMappings: [{ from: <Headstarr path>, to: <same folder as that arr sees it> }]
  arrs: [],
  // libraryName: when set (single-library mode), the library is named "<libraryName>" or, with
  // showCountInName, "<libraryName> (<count>)".
  // pathMappings: [{ from: <Headstarr path>, to: <same folder as Jellyfin sees it> }]
  jellyfin: { type: 'jellyfin', url: 'http://127.0.0.1:8096', apiKey: '', notifyScan: true, libraryName: '', showCountInName: true, pathMappings: [] },
  // Emby instead of Jellyfin (experimental): use an "emby" block with the same settings.
  // Plex (experimental): use a "plex" block: { url, token, drive, libraryName }. `drive` is where
  // the rclone drive is mounted, as Plex sees it. Plex needs no placeholders block.
  // dir: one folder for everything (one Jellyfin *movies* library). Or moviesDir + tvDir for two libraries.
  placeholders: { dir: '', moviesDir: '', tvDir: '' },
  policy: {
    // Start only when the rest of the file is expected to arrive within this fraction of the runtime.
    safetyFactor: 0.75,
    // Never start with less than this much contiguous data from the start of the file.
    minBufferMB: 64,
    // Speed is averaged over this window (seconds) before it is trusted.
    speedWindowSeconds: 120,
    minSpeedSamples: 3,
    // Assumed runtime when the arr does not know it.
    fallbackMovieMinutes: 100,
    fallbackEpisodeMinutes: 45,
    // Import finished episodes from season packs before the whole pack completes (Sonarr only).
    earlyImportPacks: true,
    videoExtensions: ['.mkv', '.mp4', '.m4v', '.avi', '.mov', '.ts', '.wmv', '.webm'],
    minVideoMB: 80,
  },
};

function merge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) out[k] = (k in base) ? merge(base[k], v) : v;
  return out;
}

/**
 * Headstarr was called Headstart until 0.3.0. When a file with the new name is missing but one
 * with the old name sits next to it, use that one, so existing installs keep their config
 * and their state (which holds the secret their playback links are keyed with).
 */
export function legacyName(file) {
  if (existsSync(file)) return file;
  const old = join(dirname(file), basename(file).replace(/^headstarr/, 'headstart'));
  return old !== file && existsSync(old) ? old : file;
}

/**
 * The media server's settings always end up in cfg.jellyfin, with `type` saying which one it is.
 * An "emby" or "plex" block takes the place of the "jellyfin" one.
 */
export function withMediaServer(raw) {
  const { emby, plex, ...rest } = raw;
  if ([rest.jellyfin, emby, plex].filter(Boolean).length > 1) throw new Error('Invalid config:\n  - use only one of "jellyfin", "emby" and "plex"');
  if (plex) return withPlex(plex, rest);
  if (!emby) return merge(DEFAULTS, rest);
  const cfg = merge(DEFAULTS, { ...rest, jellyfin: emby });
  cfg.jellyfin.type = 'emby';
  cfg.jellyfin.showCountInName = false; // Jellyfin only
  return cfg;
}

function withPlex({ url, token, drive, libraryName }, rest) {
  const cfg = merge(DEFAULTS, { ...rest, jellyfin: { url: url ?? 'http://127.0.0.1:32400', apiKey: token ?? '', libraryName: libraryName ?? 'Downloading' } });
  Object.assign(cfg.jellyfin, { type: 'plex', drive: drive ?? '', showCountInName: false });
  // Early entries live on the drive, in a folder per kind; nothing is written to a placeholder folder.
  cfg.placeholders = cfg.jellyfin.drive
    ? { dir: '', moviesDir: driveJoin(cfg.jellyfin.drive, DRIVE_DIRS.movie), tvDir: driveJoin(cfg.jellyfin.drive, DRIVE_DIRS.episode) }
    : { dir: '', moviesDir: '', tvDir: '' };
  return cfg;
}

export function loadConfig(path) {
  const file = legacyName(resolve(path ?? process.env.HEADSTARR_CONFIG ?? process.env.HEADSTART_CONFIG ?? './headstarr.config.json'));
  let raw;
  try {
    raw = readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (e) {
    throw new Error(`Cannot read config ${file}: ${e.message}`);
  }
  const cfg = withMediaServer(JSON.parse(raw));
  cfg._file = file;
  if (!isAbsolute(cfg.stateFile)) cfg.stateFile = resolve(dirname(file), cfg.stateFile);
  cfg.stateFile = legacyName(cfg.stateFile);
  validate(cfg);
  return cfg;
}

export function validate(cfg) {
  const errs = [];
  if (cfg.downloadClient.type !== 'qbittorrent') errs.push(`downloadClient.type "${cfg.downloadClient.type}" is not supported yet (qbittorrent only)`);
  const media = cfg.jellyfin.type;
  if (!['jellyfin', 'emby', 'plex'].includes(media)) errs.push(`jellyfin.type "${media}" is not supported (for Emby or Plex, use an "emby" or "plex" block)`);
  if (!cfg.jellyfin.apiKey) errs.push(`${media}.${media === 'plex' ? 'token' : 'apiKey'} is required`);
  if (media === 'plex') {
    if (!/^([a-z]:|[\\/])/i.test(cfg.jellyfin.drive ?? '')) errs.push('plex.drive is required: where the rclone drive is mounted, as Plex sees it, e.g. "H:\\\\" or "/mnt/headstarr"');
  } else if (!cfg.placeholders.dir && !cfg.placeholders.moviesDir && !cfg.placeholders.tvDir) errs.push('set placeholders.dir (one library) or placeholders.moviesDir and/or tvDir');
  if (!Array.isArray(cfg.arrs) || cfg.arrs.length === 0) errs.push('arrs: add at least one Radarr or Sonarr instance');
  for (const a of cfg.arrs ?? []) {
    if (!['radarr', 'sonarr'].includes(a.type)) errs.push(`arrs: unknown type "${a.type}"`);
    if (!a.url || !a.apiKey || !a.category) errs.push(`arrs: "${a.name ?? a.type}" needs url, apiKey and category (the download client category it uses)`);
    errs.push(...checkMappings(a.pathMappings, `arrs "${a.name ?? a.type}" pathMappings`));
  }
  errs.push(...checkMappings(cfg.downloadClient.pathMappings, 'downloadClient.pathMappings'));
  errs.push(...checkMappings(cfg.jellyfin.pathMappings, `${media}.pathMappings`));
  if (!['on', 'localhost', 'off'].includes(cfg.server.statusPage)) errs.push('server.statusPage must be "on", "localhost" or "off"');
  if (!/^https?:\/\//i.test(cfg.server.publicBaseUrl ?? '')) errs.push('server.publicBaseUrl must start with http:// or https://');
  const p = cfg.policy;
  if (!(p.safetyFactor > 0 && p.safetyFactor <= 1)) errs.push('policy.safetyFactor must be in (0, 1]');
  if (errs.length) throw new Error('Invalid config:\n  - ' + errs.join('\n  - '));
}
