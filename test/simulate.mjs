// Manual end-to-end check: serve a finished file through the relay as if it were still
// downloading (prefix grows at --mbps), so real Jellyfin playback can be observed.
// usage: node test/simulate.mjs <file> <port> <startMB> <mbps> <token>
import { statSync } from 'node:fs';
import { basename } from 'node:path';
import { createRelay } from '../src/relay.js';

const [file, port = '8097', startMB = '300', mbps = '15', token = 'f'.repeat(24)] = process.argv.slice(2);
const size = statSync(file).size;
const PIECE = 4 * 1048576;
const t0 = Date.now();
const available = () => Math.min(size, (Number(startMB) + Number(mbps) * (Date.now() - t0) / 1000) * 1048576);
let waits = 0;

const entry = {
  name: basename(file), size,
  path: async () => file,
  waitFor: async (start, len, signal) => {
    const tailStart = size - PIECE;
    if (start >= tailStart) return; // first/last pieces arrive first
    let waited = false;
    while (start + len > available()) {
      if (signal.aborted) throw new Error('aborted');
      if (!waited) { waited = true; waits++; console.log(`wait at ${Math.round(start / 1048576)} MB (have ${Math.round(available() / 1048576)} MB)`); }
      await new Promise((r) => setTimeout(r, 250));
    }
  },
};

const server = createRelay({ lookup: async (t) => (t === token ? entry : null), renderStatus: async () => `<p>sim: ${Math.round(available() / 1048576)} / ${Math.round(size / 1048576)} MB, waits ${waits}</p>` });
server.listen(Number(port), '127.0.0.1', () => console.log(`sim relay on ${port}, ${Math.round(size / 1048576)} MB, start ${startMB} MB, ${mbps} MB/s`));
setInterval(() => console.log(`have ${Math.round(available() / 1048576)} MB, waits ${waits}`), 30000);
