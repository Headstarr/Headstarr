#!/usr/bin/env node
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { log, setLevel } from './log.js';
import { QbittorrentClient } from './clients/qbittorrent.js';
import { ArrClient } from './clients/arr.js';
import { JellyfinClient } from './clients/jellyfin.js';
import { EmbyClient } from './clients/emby.js';
import { Engine } from './engine.js';
import { createRelay } from './relay.js';

const cfg = loadConfig(process.argv[2]);
setLevel(cfg.logLevel);
log.info(`Headstarr starting (config ${cfg._file})`);

const KEEP_NOTE = 'Headstarr puts placeholders for downloads in progress here.\r\n'
  + 'Keep this file: Jellyfin ignores a library folder that is empty when it scans.\r\n';

for (const d of [cfg.placeholders.dir, cfg.placeholders.moviesDir, cfg.placeholders.tvDir]) {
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

const emby = cfg.jellyfin.type === 'emby';
if (emby) log.info('Emby support is experimental; please report how it goes: https://github.com/Headstarr/Headstarr/issues');

const engine = new Engine(cfg, {
  dl: new QbittorrentClient(cfg.downloadClient),
  arrs: cfg.arrs.map((a) => new ArrClient(a)),
  jellyfin: emby ? new EmbyClient(cfg.jellyfin) : new JellyfinClient(cfg.jellyfin),
});
await engine.load();

const status = { mode: cfg.server.statusPage, password: cfg.server.statusPassword };
const server = createRelay({ lookup: (t) => engine.lookup(t), renderStatus: () => engine.renderStatus(), status });
server.listen(cfg.server.port, cfg.server.bind, () => {
  const page = status.mode === 'off' ? 'status page off'
    : `status page ${status.mode === 'localhost' ? 'on this machine only' : 'on'}${status.password ? ', password protected' : ''}`;
  log.info(`relay on http://${cfg.server.bind}:${cfg.server.port}/ (public ${cfg.server.publicBaseUrl}); ${page}`);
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
