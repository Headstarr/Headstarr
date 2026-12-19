import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileState, renderStatusPage } from '../src/ui.js';

test('status page escapes titles and file names', () => {
  const html = renderStatusPage({ rows: [{ title: '<script>x</script>', progress: 0.5, speed: 1, size: 100,
    files: [{ name: 'a"b<i>.mkv', note: 'buffering (1/64 MB)' }] }], playable: 0, updated: new Date() });
  assert.ok(!html.includes('<script>x</script>'));
  assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(!html.includes('a"b<i>'));
});

test('status page shows the empty state and the stale-name notice', () => {
  assert.match(renderStatusPage({ rows: [] }), /Nothing downloading/);
  assert.match(renderStatusPage({ rows: [], staleName: { seen: 'Downloading (1)', want: 'Downloading (2)' } }), /Restarting Jellyfin fixes this/);
});

test('file lines get the right state', () => {
  assert.equal(fileState({ note: 'playable now', placeholder: true }), 'ok');
  assert.equal(fileState({ note: 'imported (finished early)' }), 'lib');
  assert.equal(fileState({ note: 'finished, importing' }), 'done');
  assert.equal(fileState({ note: 'downloaded, waiting for import' }), 'done');
  assert.equal(fileState({ note: 'too slow for now (needs ~9 min for 5 min of video)' }), 'wait');
  assert.equal(fileState({ note: 'could not tell which episode this is' }), 'err');
});
