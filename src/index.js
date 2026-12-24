#!/usr/bin/env node
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { log, setLevel } from './log.js';
import { QbittorrentClient } from './clients/qbittorrent.js';
import { ArrClient } from './clients/arr.js';
import { JellyfinClient } from './clients/jellyfin.js';
import { EmbyClient } from './clients/emby.js';
import { PlexClient } from './clients/plex.js';
import { Engine } from './engine.js';
import { createRelay } from './relay.js';

const cfg = loadConfig(process.argv[2]);
setLevel(cfg.logLevel);
log.info(`Headstarr starting (config ${cfg._file})`);

const KEEP_NOTE = 'Headstarr puts placeholders for downloads in progress here.\r\n'
  + 'Keep this file: Jellyfin ignores a library folder that is empty when it scans.\r\n';

const type = cfg.jellyfin.type;
// For Plex these are folders on the drive that Headstarr itself serves: nothing to prepare.
for (const d of type === 'plex' ? [] : [cfg.placeholders.dir, cfg.placeholders.moviesDir, cfg.placeholders.tvDir]) {
  if (!d) continue;
  await mkdir(d, { recursive: true });
  // Jellyfin skips a library folder that is empty during a scan and then never watches or
  // rescans it, so placeholders would not show up. A small note keeps the folder non-empty;
  // Jellyfin does not list .txt files in a movie library.
  // Installs from before the rename have the note as headstart.txt: rename it rather than keep two.
  await rename(join(d, 'headstart.txt'), join(d, 'headstarr.txt')).catch(() => {});
  await writeFile(join(d, 'headstarr.txt'), KEEP_NOTE, { flag: 'wx' }).catch((err) => {
    if (err.code !== 'EEXIST') log.warn(`could not write ${join(d, 'headstarr.txt')}`, err);
  });
}

const Client = { emby: EmbyClient, plex: PlexClient }[type] ?? JellyfinClient;
if (type !== 'jellyfin') log.info(`${type === 'emby' ? 'Emby' : 'Plex'} support is experimental; please report how it goes: https://github.com/Headstarr/Headstarr/issues`);

const engine = new Engine(cfg, {
  dl: new QbittorrentClient(cfg.downloadClient),
  arrs: cfg.arrs.map((a) => new ArrClient(a)),
  jellyfin: new Client(cfg.jellyfin),
});
await engine.load();

const status = { mode: cfg.server.statusPage, password: cfg.server.statusPassword };
const drive = type === 'plex' ? { token: engine.driveToken, lookup: (p) => engine.driveLookup(p) } : null;
const server = createRelay({ lookup: (t) => engine.lookup(t), renderStatus: () => engine.renderStatus(), status, drive });
server.listen(cfg.server.port, cfg.server.bind, () => {
  const page = status.mode === 'off' ? 'status page off'
    : `status page ${status.mode === 'localhost' ? 'on this machine only' : 'on'}${status.password ? ', password protected' : ''}`;
  log.info(`relay on http://${cfg.server.bind}:${cfg.server.port}/ (public ${cfg.server.publicBaseUrl}); ${page}`);
  // Whoever has this address can see and play what is downloading, like a playback link.
  if (drive) log.info(`address for rclone (--http-url): ${cfg.server.publicBaseUrl.replace(/\/+$/, '')}/drive/${drive.token}/`);
});

let running = false;
async function loop() {
  if (running) return;
  running = true;
  try { await engine.tick(); } catch (e) { log.error('tick failed', e); } finally { running = false; }
}
await loop();
const timer = setInterval(loop, cfg.pollSeconds * 1000);

function shutdown(sig) {
  log.info(`${sig}: shutting down`);
  clearInterval(timer);
  server.close();
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
