/**
 * Path mappings, for setups where programs see the same folder under different paths
 * (typically Docker: qBittorrent writes to /downloads, Headstarr sees it as /data/downloads).
 * Same idea as Radarr/Sonarr "Remote Path Mappings".
 *
 * A mapping is { from, to }. The longest `from` that is a whole-folder prefix of the path wins;
 * matching ignores case and / vs \. The rest of the path is re-joined with the separator `to` uses.
 */

const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');

export function mapPath(path, mappings) {
  if (!path || !mappings?.length) return path;
  const p = norm(path);
  const pl = p.toLowerCase();
  let best = null;
  for (const m of mappings) {
    if (!m?.from || m.to === undefined) continue;
    const from = norm(m.from).toLowerCase();
    if (pl === from || pl.startsWith(from + '/') || from === '') {
      if (!best || norm(m.from).length > norm(best.from).length) best = m;
    }
  }
  if (!best) return path;
  const rest = p.slice(norm(best.from).length).replace(/^\/+/, '');
  const to = String(best.to);
  const sep = to.includes('\\') || (/^[a-z]:/i.test(to) && !to.includes('/')) ? '\\' : '/';
  const base = to.replace(/[\\/]+$/, '');
  if (!rest) return base || sep;
  return `${base}${sep}${rest.split('/').join(sep)}`;
}

/** Validate a mappings array from the config; returns error strings. */
export function checkMappings(mappings, where) {
  if (mappings === undefined) return [];
  if (!Array.isArray(mappings)) return [`${where} must be a list of { "from": ..., "to": ... }`];
  return mappings.flatMap((m, i) => (m && typeof m.from === 'string' && typeof m.to === 'string' && m.from
    ? [] : [`${where}[${i}] needs "from" and "to" folder paths`]));
}
