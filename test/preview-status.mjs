// Manual check: write the status page with made-up downloads to an HTML file to look at.
// usage: node test/preview-status.mjs <out.html> [empty]
import { writeFileSync } from 'node:fs';
import { renderStatusPage } from '../src/ui.js';

const GB = 1073741824;
const rows = [
  { title: 'The Long Orbit (2025)', arr: 'radarr4k', quality: 'Bluray-2160p', progress: 0.41, speed: 14.2 * 1048576, size: 31.4 * GB, etaSec: 1310,
    files: [{ name: 'The Long Orbit (2025) 2160p.mkv', note: 'playable now', placeholder: true }] },
  { title: 'Harbor Lights', arr: 'sonarr', progress: 0.63, speed: 8.7 * 1048576, size: 14.2 * GB, etaSec: 620,
    files: [
      { name: 'S02E01', note: 'imported (finished early)' },
      { name: 'S02E02', note: 'imported (finished early)' },
      { name: 'S02E03', note: 'playable now', placeholder: true },
      { name: 'S02E04', note: 'buffering (40/64 MB)' },
    ] },
  { title: 'Quiet Fields (2019)', arr: 'radarr', quality: 'WEBDL-1080p', progress: 0.07, speed: 0.9 * 1048576, size: 6.1 * GB, etaSec: 6500,
    files: [{ name: 'Quiet.Fields.2019.1080p.WEB.mkv', note: 'too slow for now (needs ~108 min for 96 min of video)', etaSec: 1500 }] },
  { title: 'Paper Boats (2024)', arr: 'radarr', quality: 'Bluray-1080p', progress: 1, speed: 0, size: 9.8 * GB, etaSec: null,
    files: [{ name: 'Paper Boats (2024) 1080p.mkv', note: 'downloaded, waiting for import' }] },
  { title: 'Some.Release.Name', note: 'error: GET http://127.0.0.1:7878/api/v3/queue timed out after 60000 ms' },
];
const empty = process.argv[3] === 'empty';
writeFileSync(process.argv[2], renderStatusPage({ rows: empty ? [] : rows, playable: empty ? 0 : 2, updated: new Date(), staleName: empty ? null : { seen: 'Downloading (1)', want: 'Downloading (2)' } }));
console.log('written', process.argv[2]);
