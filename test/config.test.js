import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { legacyName, loadConfig } from '../src/config.js';

const minimal = (extra = {}) => JSON.stringify({
  jellyfin: { apiKey: 'k' },
  placeholders: { dir: '/x' },
  arrs: [{ type: 'radarr', url: 'http://r', apiKey: 'k', category: 'radarr' }],
  ...extra,
});

test('installs from before the rename keep their config and state file names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'headstarr-config-'));
  try {
    await writeFile(join(dir, 'headstart.config.json'), minimal());
    await writeFile(join(dir, 'headstart-state.json'), '{}');
    const cfg = loadConfig(join(dir, 'headstarr.config.json'));
    assert.equal(cfg._file, join(dir, 'headstart.config.json'), 'falls back to the old config name');
    assert.equal(cfg.stateFile, join(dir, 'headstart-state.json'), 'keeps the old state file (it holds the link secret)');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('new names win when both exist, and nothing is invented when neither does', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'headstarr-config-'));
  try {
    await writeFile(join(dir, 'headstarr.config.json'), minimal());
    await writeFile(join(dir, 'headstart.config.json'), minimal());
    await writeFile(join(dir, 'headstart-state.json'), '{}');
    await writeFile(join(dir, 'headstarr-state.json'), '{}');
    const cfg = loadConfig(join(dir, 'headstarr.config.json'));
    assert.equal(cfg._file, join(dir, 'headstarr.config.json'));
    assert.equal(cfg.stateFile, join(dir, 'headstarr-state.json'));
    assert.equal(legacyName(join(dir, 'other.json')), join(dir, 'other.json'));
    assert.equal(legacyName(join(dir, 'headstarr-missing.json')), join(dir, 'headstarr-missing.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an explicitly configured state file is used as given', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'headstarr-config-'));
  try {
    await writeFile(join(dir, 'headstarr.config.json'), minimal({ stateFile: './data/state.json' }));
    const cfg = loadConfig(join(dir, 'headstarr.config.json'));
    assert.equal(cfg.stateFile, join(dir, 'data', 'state.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
