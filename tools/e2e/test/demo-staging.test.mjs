// The demo projects are copied from host-extra/resources to host/resources when only the former has them (lib/common.mjs stageDemoProjects): no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stageDemoProjects } from '../lib/common.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('stageDemoProjects copies host-extra/resources demo projects to host/resources once, and leaves an existing copy alone', () => {
  const root = fs.mkdtempSync(path.join(repo, 'tools', 'e2e', '.tmp-test-demo-'));
  try {
    const src = path.join(root, 'lift', 'out-app', 'host-extra', 'resources', 'Data', 'Demo projects');
    const dst = path.join(root, 'lift', 'out-app', 'host', 'resources', 'Data', 'Demo projects');
    fs.mkdirSync(path.join(src, 'Demo songs'), { recursive: true });
    fs.writeFileSync(path.join(src, 'NewStuff.flp'), 'flp');
    fs.writeFileSync(path.join(src, 'Demo songs', 'Song.flp'), 'song');
    assert.equal(stageDemoProjects(root), dst);
    assert.equal(fs.readFileSync(path.join(dst, 'NewStuff.flp'), 'utf8'), 'flp');
    assert.equal(fs.readFileSync(path.join(dst, 'Demo songs', 'Song.flp'), 'utf8'), 'song');
    fs.writeFileSync(path.join(dst, 'NewStuff.flp'), 'kept');
    assert.equal(stageDemoProjects(root), null);
    assert.equal(fs.readFileSync(path.join(dst, 'NewStuff.flp'), 'utf8'), 'kept');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stageDemoProjects replaces an interrupted copy, and leaves no temporary copy behind', () => {
  const root = fs.mkdtempSync(path.join(repo, 'tools', 'e2e', '.tmp-test-demo-'));
  try {
    const src = path.join(root, 'lift', 'out-app', 'host-extra', 'resources', 'Data', 'Demo projects');
    const dst = path.join(root, 'lift', 'out-app', 'host', 'resources', 'Data', 'Demo projects');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'NewStuff.flp'), 'flp');
    fs.mkdirSync(`${dst}.tmp`, { recursive: true });
    fs.writeFileSync(path.join(`${dst}.tmp`, 'NewStuff.flp'), 'cut');
    assert.equal(stageDemoProjects(root), dst);
    assert.equal(fs.readFileSync(path.join(dst, 'NewStuff.flp'), 'utf8'), 'flp');
    assert.equal(fs.existsSync(`${dst}.tmp`), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stageDemoProjects copies nothing and makes no host/resources folder without the installer demo projects', () => {
  const root = fs.mkdtempSync(path.join(repo, 'tools', 'e2e', '.tmp-test-demo-'));
  try {
    assert.equal(stageDemoProjects(root), null);
    assert.equal(fs.existsSync(path.join(root, 'lift', 'out-app', 'host')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
