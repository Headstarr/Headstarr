import { createServer } from 'node:http';
import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { log } from './log.js';
import { ICON_SVG } from './ui.js';

const LOCAL = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** Is this request allowed to see the status page? Returns null if yes, else [status, message, headers]. */
export function statusAccess(req, { mode = 'on', password = '' } = {}) {
  if (mode === 'off') return [404, 'not found', {}];
  if (mode === 'localhost' && !LOCAL.has(req.socket?.remoteAddress)) return [403, 'status page is only available on this machine', {}];
  if (!password) return null;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization ?? '');
  const given = m ? Buffer.from(m[1], 'base64').toString('utf8').replace(/^[^:]*:/, '') : '';
  // Compare fixed-length digests so the check takes the same time whatever was typed.
  const h = (s) => createHash('sha256').update(s).digest();
  if (m && timingSafeEqual(h(given), h(password))) return null;
  return [401, 'password required', { 'WWW-Authenticate': 'Basic realm="Headstarr", charset="UTF-8"' }];
}

const MIME = {
  '.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.m4v': 'video/x-m4v', '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime', '.ts': 'video/mp2t', '.webm': 'video/webm', '.wmv': 'video/x-ms-wmv',
};
const CHUNK = 1024 * 1024;

/**
 * HTTP relay that serves a file which is still being downloaded.
 * Bytes are only sent once the pieces holding them are complete; when playback catches up
 * with the download, the response simply waits. Pre-allocated files contain zeros where data
 * has not arrived yet, so reading the file directly would feed garbage to the player.
 *
 * lookup(token) must return null or:
 *   { name, size, path(): Promise<string|null>, waitFor(start, len, signal): Promise<void> }
 * status: { mode: 'on' | 'localhost' | 'off', password } for the status page at "/".
 * drive: { token, lookup(path) } serves plain folder pages at /drive/<token>/ that rclone can mount
 * (for Plex, which needs files). lookup returns { dir: [names] }, { file: entry } or null.
 */
export function createRelay({ lookup, renderStatus, status = {}, drive = null }) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/health') return send(res, 200, 'ok', 'text/plain', false);
      if (url.pathname === '/icon.svg' || url.pathname === '/favicon.ico') {
        return send(res, 200, ICON_SVG, 'image/svg+xml', false, { 'Cache-Control': 'public, max-age=86400' });
      }
      if (url.pathname === '/' && renderStatus) {
        const denied = statusAccess(req, status);
        if (denied) return send(res, denied[0], denied[1], 'text/plain', false, denied[2]);
        return send(res, 200, await renderStatus(), 'text/html; charset=utf-8', false);
      }
      if (drive && url.pathname.startsWith('/drive/')) return await serveDrive(req, res, url.pathname, drive);
      const m = url.pathname.match(/^\/s\/([a-f0-9]{16,64})(?:\/.*)?$/);
      if (!m || !['GET', 'HEAD'].includes(req.method)) return send(res, 404, 'not found', 'text/plain');
      const entry = await lookup(m[1]);
      if (!entry) return send(res, 404, 'unknown or finished download', 'text/plain');
      await serveFile(req, res, entry);
    } catch (e) {
      log.warn(`relay: ${req.method} ${req.url} failed`, e);
      if (!res.headersSent) send(res, 500, 'error', 'text/plain'); else res.destroy();
    }
  });
  // Waiting for data can take a while; never time the client out.
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 65000;
  return server;
}

// Playback responses allow any origin (web players fetch them); the status page and health do not.
function send(res, status, body, type, cors = true, extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...(cors ? { 'Access-Control-Allow-Origin': '*' } : {}), ...extra });
  res.end(body);
}

const digest = (s) => createHash('sha256').update(s).digest();
const html = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Folder pages (links only, folders end in "/") and the files in them. */
async function serveDrive(req, res, pathname, drive) {
  const m = /^\/drive\/([^/]+)\/(.*)$/.exec(pathname);
  if (!m || !['GET', 'HEAD'].includes(req.method) || !timingSafeEqual(digest(m[1]), digest(drive.token))) return send(res, 404, 'not found', 'text/plain', false);
  let path;
  try { path = decodeURIComponent(m[2]); } catch { return send(res, 400, 'bad address', 'text/plain', false); }
  const found = await drive.lookup(path);
  if (!found) return send(res, 404, 'not found', 'text/plain', false);
  if (found.file) return serveFile(req, res, found.file);
  const links = found.dir.map((n) => `<li><a href="./${encodeURIComponent(n.replace(/\/$/, ''))}${n.endsWith('/') ? '/' : ''}">${html(n)}</a></li>`);
  return send(res, 200, `<!doctype html><meta charset="utf-8"><title>Headstarr</title><ul>${links.join('')}</ul>`, 'text/html; charset=utf-8', false, { 'Cache-Control': 'no-store' });
}

export function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  let start, end;
  if (m[1] === '') { // suffix range: last N bytes
    const n = Number(m[2]);
    if (!n) return null;
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return null;
  return { start, end, partial: true };
}

async function serveFile(req, res, entry) {
  const size = entry.size;
  const range = parseRange(req.headers.range, size);
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': MIME[extname(entry.name).toLowerCase()] ?? 'application/octet-stream',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  };
  if (!range) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  const length = range.end - range.start + 1;
  headers['Content-Length'] = String(length);
  if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;

  if (entry.modified) headers['Last-Modified'] = new Date(entry.modified).toUTCString();

  // On a drive, one read that waits can block the whole file for every program (seen on Windows),
  // so a jump far past the download is refused at once instead of left waiting.
  if (req.method === 'GET' && await entry.tooFar?.(range.start)) return send(res, 503, 'not downloaded yet', 'text/plain');

  const path = await entry.path();
  if (!path && !(entry.tooFar && req.method === 'HEAD')) return send(res, 503, 'file not on disk yet', 'text/plain');

  res.writeHead(range.partial ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();

  const ctrl = new AbortController();
  // The response closing (finished, or the player hung up) ends the transfer.
  res.on('close', () => ctrl.abort());
  const fh = await open(path, 'r');
  try {
    let pos = range.start;
    while (pos <= range.end && !ctrl.signal.aborted) {
      const n = Math.min(CHUNK - (pos % CHUNK), range.end - pos + 1); // align reads to 1 MiB
      await entry.waitFor(pos, n, ctrl.signal);
      // Fresh buffer per chunk: res.write() keeps a reference until it is flushed.
      const buf = Buffer.allocUnsafe(n);
      const { bytesRead } = await fh.read(buf, 0, n, pos);
      if (bytesRead <= 0) throw new Error(`short read at ${pos}`);
      const ok = res.write(bytesRead === n ? buf : buf.subarray(0, bytesRead));
      pos += bytesRead;
      if (!ok) await drained(res, ctrl.signal);
    }
    res.end();
  } catch (e) {
    if (!ctrl.signal.aborted) log.warn(`relay: stream of "${entry.name}" ended early`, e);
    res.destroy();
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Wait until the response can take more data, or the transfer was aborted.
 * An abort that already happened must count too: 'abort' never fires again, and waiting on it
 * would leave this request (and its open file) hanging until garbage collection.
 */
export function drained(res, signal) {
  if (signal.aborted || res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done); res.off('close', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
    signal.addEventListener('abort', done, { once: true });
  });
}
