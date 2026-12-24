import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';

/** A random secret for this install; kept in the state file. */
export const newSecret = () => randomBytes(32).toString('hex');

/**
 * The token in a playback link. Keyed with this install's secret, so knowing a torrent's
 * (public) info-hash is not enough to work out the link.
 */
export function tokenFor(hash, fileIndex, secret) {
  if (!secret) throw new Error('tokenFor needs the install secret');
  return createHmac('sha256', secret).update(`${hash.toLowerCase()}:${fileIndex}`).digest('hex').slice(0, 32);
}

/** Windows/Linux-safe file and folder names. */
export function safeName(s) {
  return String(s ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim() || 'Unknown';
}

const pad = (n) => String(n).padStart(2, '0');

/**
 * Single-library mode: `placeholders.dir` holds movies AND episodes in one Jellyfin movie library.
 * Otherwise movies go to `moviesDir` (movie library) and episodes to `tvDir` (shows library).
 */
export const singleLibrary = (cfg) => !!cfg.placeholders.dir;

export function placeholderRootFor(cfg, kind) {
  if (cfg.placeholders.dir) return cfg.placeholders.dir;
  return kind === 'movie' ? cfg.placeholders.moviesDir : cfg.placeholders.tvDir;
}

export function episodeCode(eps) {
  return `S${pad(eps[0].season)}E${pad(eps[0].episode)}` + (eps.length > 1 ? `-E${pad(eps[eps.length - 1].episode)}` : '');
}

/** Emby documents [tmdbid=1]; Jellyfin documents [tmdbid-1]. */
const idSep = (cfg) => (cfg.jellyfin?.type === 'emby' ? '=' : '-');

/**
 * Where the placeholder (.strm) for a file goes. Folder names carry the TMDb / TVDb id so
 * Jellyfin matches the right title immediately. In single-library mode an episode gets a folder
 * of its own and is described by an .nfo written next to it (see writeEpisodeExtras).
 */
export function placeholderPath(cfg, media, fileName) {
  const root = placeholderRootFor(cfg, media.kind);
  if (!root) return null;
  if (media.kind === 'movie') {
    const t = safeName(media.title);
    const y = media.year ? ` (${media.year})` : '';
    const folder = `${t}${y}${media.tmdbId ? ` [tmdbid${idSep(cfg)}${media.tmdbId}]` : ''}`;
    const version = /2160|4k|uhd/i.test(media.quality ?? '') ? ' - 2160p' : '';
    return join(root, folder, `${t}${y}${version}.strm`);
  }
  const s = media.series;
  const t = safeName(s.title);
  const eps = media.fileEpisodes;
  if (!eps?.length) return null;
  const code = episodeCode(eps);
  if (singleLibrary(cfg)) return join(root, `${t} - ${code}`, `${t} - ${code}.strm`);
  const folder = `${t}${s.year ? ` (${s.year})` : ''}${s.tvdbId ? ` [tvdbid${idSep(cfg)}${s.tvdbId}]` : ''}`;
  return join(root, folder, `Season ${pad(eps[0].season)}`, `${t} - ${code}.strm`);
}

/**
 * Plex does not play .strm files. For Plex an early entry is a file on a virtual drive that
 * Headstarr serves, and nothing is written to disk.
 */
export const onDrive = (cfg) => cfg.jellyfin?.type === 'plex';

export const DRIVE_DIRS = { movie: 'Movies', episode: 'TV' };

/** Where a file is on that drive, with forward slashes. Named the way Plex documents it. */
export function drivePath(media, fileName) {
  const ext = extname(fileName).toLowerCase();
  if (media.kind === 'movie') {
    const t = `${safeName(media.title)}${media.year ? ` (${media.year})` : ''}`;
    const version = /2160|4k|uhd/i.test(media.quality ?? '') ? ' - 2160p' : '';
    return `${DRIVE_DIRS.movie}/${t}${media.tmdbId ? ` {tmdb-${media.tmdbId}}` : ''}/${t}${version}${ext}`;
  }
  const { series: s, fileEpisodes: eps } = media;
  if (!eps?.length) return null;
  const t = safeName(s.title);
  const folder = `${t}${s.year ? ` (${s.year})` : ''}${s.tvdbId ? ` {tvdb-${s.tvdbId}}` : ''}`;
  return `${DRIVE_DIRS.episode}/${folder}/Season ${pad(eps[0].season)}/${t} - ${episodeCode(eps)}${ext}`;
}

/** A place on the drive as Plex sees it; `drive` is where the drive is mounted, e.g. "H:\\" or "/mnt/headstarr". */
export function driveJoin(drive, path) {
  const sep = /^[a-z]:|\\/i.test(drive) ? '\\' : '/';
  return `${drive.replace(/[\\/]+$/, '')}${sep}${path.split('/').join(sep)}`;
}

const xml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

/** Movie-style .nfo describing an episode, so it reads well inside a movie library. */
export function episodeNfo(media) {
  const eps = media.fileEpisodes;
  const names = eps.map((e) => e.title).filter(Boolean).join(' / ');
  const title = `${media.series.title} · ${episodeCode(eps)}${names ? ` · ${names}` : ''}`;
  const runtime = eps.reduce((s, e) => s + (e.runtime || 0), 0) || media.series.runtime || '';
  return `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <title>${xml(title)}</title>
  <sorttitle>${xml(`${media.series.title} ${episodeCode(eps)}`)}</sorttitle>
  <plot>${xml(eps.map((e) => e.overview).filter(Boolean).join('\n\n'))}</plot>
  ${runtime ? `<runtime>${runtime}</runtime>` : ''}
  ${eps[0].airDate ? `<premiered>${xml(eps[0].airDate)}</premiered>` : ''}
  <lockdata>true</lockdata>
</movie>
`;
}

/** Write the .nfo and the series poster next to an episode placeholder (before the .strm). */
export async function writeEpisodeExtras(phPath, media, fetchImpl = fetch) {
  const dir = dirname(phPath);
  await mkdir(dir, { recursive: true });
  await writeFile(phPath.replace(/\.strm$/i, '.nfo'), episodeNfo(media), 'utf8');
  const url = media.series.posterUrl;
  if (!url) return;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(20000) });
    if (res.ok) await writeFile(join(dir, 'poster.jpg'), Buffer.from(await res.arrayBuffer()));
  } catch { /* poster is a nicety */ }
}

export async function writePlaceholder(path, url) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, url + '\n', 'utf8');
}

/** Remove the .strm and any folders left empty, never going above `root`. */
export async function removePlaceholder(path, root) {
  await rm(path, { force: true });
  const top = resolve(root).toLowerCase();
  let dir = dirname(resolve(path));
  while (dir.toLowerCase().startsWith(top) && dir.toLowerCase() !== top) {
    let entries;
    try { entries = await readdir(dir); } catch { break; }
    // Jellyfin may drop metadata/image files next to the placeholder; those can go too.
    const leftovers = entries.filter((e) => !/\.(nfo|jpg|jpeg|png|webp)$/i.test(e) && e !== 'metadata');
    if (leftovers.length) break;
    await rm(dir, { recursive: true, force: true });
    dir = dirname(dir);
  }
}

export function relayUrl(cfg, token, fileName) {
  return `${cfg.server.publicBaseUrl.replace(/\/+$/, '')}/s/${token}/${encodeURIComponent(basename(fileName))}`;
}
