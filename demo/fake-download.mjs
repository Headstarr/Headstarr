// Demo only: pretends to be qBittorrent + Radarr so Headstarr can be shown (and filmed) without a
// real download. It "downloads" a file that is already on disk by reporting its pieces as arriving
// in order at a speed you control, then "imports" it into a movies folder (hardlink) like Radarr.
//
// usage: node demo/fake-download.mjs <config.json>
//   config: { port, file, moviesDir, movie: { title, year, tmdbId, runtime, quality },
//             mbps, jellyfin: { url, apiKey } }
// control while running (POST): /demo/speed?mbps=N   /demo/jump?mb=N   /demo/pause   /demo/reset
import { createServer } from 'node:http';
import { linkSync, mkdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const PIECE = 4 * 1048576;
const HASH = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const size = statSync(cfg.file).size;
const pieces = Math.ceil(size / PIECE);
const m = cfg.movie;

let have = 0;              // bytes downloaded, in order
let mbps = cfg.mbps ?? 1;
let last = Date.now();
let seq = false, firstLast = false;
let imported = false, importAt = null;

function advance() {
  const now = Date.now();
  have = Math.min(size, have + (mbps * 1048576 * (now - last)) / 1000);
  last = now;
  if (have >= size && !imported && importAt == null) importAt = now + 6000;
  if (importAt != null && now >= importAt && !imported) doImport();
}

function doImport() {
  imported = true;
  const name = `${m.title} (${m.year})`;
  const dir = join(cfg.moviesDir, name);
  mkdirSync(dir, { recursive: true });
  const dest = join(dir, `${name} ${m.quality}${extname(cfg.file)}`);
  if (!existsSync(dest)) linkSync(cfg.file, dest);
  console.log(`imported -> ${dest}`);
  if (cfg.jellyfin) {
    fetch(`${cfg.jellyfin.url}/Library/Refresh`, { method: 'POST', headers: { Authorization: `MediaBrowser Token="${cfg.jellyfin.apiKey}"` } })
      .catch((e) => console.log('jellyfin refresh failed', e.message));
  }
}

const statesNow = () => {
  const full = Math.floor(have / PIECE);
  return Array.from({ length: pieces }, (_, i) => {
    if (i < full || have >= size) return 2;
    if (firstLast && (i === 0 || i === pieces - 1) && have > 0) return 2; // first/last arrive first
    return i === full ? 1 : 0;
  });
};

const json = (res, body, status = 200, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

createServer((req, res) => {
  advance();
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const q = (k) => url.searchParams.get(k);

  // ---- demo controls ----
  if (p === '/demo/speed') { mbps = Number(q('mbps')); return json(res, { mbps }); }
  if (p === '/demo/jump') { have = Math.min(size, Number(q('mb')) * 1048576); return json(res, { haveMB: have / 1048576 }); }
  if (p === '/demo/pause') { mbps = 0; return json(res, { mbps }); }
  if (p === '/demo/reset') { have = 0; imported = false; importAt = null; seq = firstLast = false; return json(res, { ok: true }); }
  if (p === '/demo/state') return json(res, { haveMB: Math.round(have / 1048576), sizeMB: Math.round(size / 1048576), mbps, imported });

  // ---- qBittorrent WebUI API v2 ----
  if (p === '/api/v2/auth/login') { res.writeHead(200, { 'Set-Cookie': 'SID=demo; HttpOnly; path=/' }); return res.end('Ok.'); }
  if (p === '/api/v2/app/preferences') return json(res, { temp_path_enabled: false, temp_path: '' });
  if (p === '/api/v2/torrents/info') {
    if (q('category') && q('category') !== 'radarr') return json(res, []);
    const progress = have / size;
    return json(res, [{
      hash: HASH, name: basename(cfg.file), category: 'radarr', state: progress >= 1 ? 'uploading' : 'downloading',
      progress, amount_left: size - have, dlspeed: progress >= 1 ? 0 : Math.round(mbps * 1048576), size,
      save_path: dirname(cfg.file), seq_dl: seq, f_l_piece_prio: firstLast, num_seeds: 23,
    }]);
  }
  if (p === '/api/v2/torrents/files') return json(res, [{ index: 0, name: basename(cfg.file), size, progress: have / size, priority: 1, piece_range: [0, pieces - 1] }]);
  if (p === '/api/v2/torrents/properties') return json(res, { piece_size: PIECE });
  if (p === '/api/v2/torrents/pieceStates') return json(res, statesNow());
  if (p === '/api/v2/torrents/toggleSequentialDownload') { seq = !seq; return json(res, {}); }
  if (p === '/api/v2/torrents/toggleFirstLastPiecePrio') { firstLast = !firstLast; return json(res, {}); }

  // ---- Radarr API v3 ----
  if (p === '/api/v3/queue') {
    const records = imported ? [] : [{
      downloadId: HASH.toUpperCase(), movieId: 1, title: basename(cfg.file, extname(cfg.file)),
      movie: { title: m.title, year: m.year, tmdbId: m.tmdbId, runtime: m.runtime },
      quality: { quality: { name: m.quality } },
    }];
    return json(res, { page: 1, pageSize: 200, totalRecords: records.length, records });
  }
  if (p === '/api/v3/movie/1') return json(res, { id: 1, title: m.title, hasFile: imported });

  json(res, { error: 'not faked', path: p }, 404);
}).listen(cfg.port, '127.0.0.1', () => console.log(`fake qBittorrent+Radarr on ${cfg.port}: ${basename(cfg.file)} ${Math.round(size / 1048576)} MB at ${mbps} MB/s`));
