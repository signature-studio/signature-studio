// The page of a scenario (lib/scenario.mjs ownPage, Issue #1740): a boolean that defaults to false, and the seven language scenarios of settings that have it.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineScenario } from '../lib/scenario.mjs';
import { lateWriteGated } from '../lib/plan.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const run = () => ({ ok: true });

test('defineScenario keeps ownPage as a boolean, false by default', () => {
  assert.equal(defineScenario({ id: 'settings/language-de', run }).ownPage, false);
  assert.equal(defineScenario({ id: 'settings/language-de', ownPage: true, run }).ownPage, true);
  assert.equal(defineScenario({ id: 'settings/language-de', ownPage: false, run }).ownPage, false);
});

test('an ownPage scenario gates on the audio late-write loss as the shared page does (its own page does not make it lenient)', () => {
  assert.equal(lateWriteGated(defineScenario({ id: 'settings/language-de', ownPage: true, run })), true);
  assert.equal(lateWriteGated(defineScenario({ id: 'settings/page-about-tab', run })), false);
  assert.equal(lateWriteGated(defineScenario({ id: 'audio/meter-level', run })), true);
});

test('the seven settings language scenarios run in a page of their own; page-about-tab does not', async () => {
  const dir = path.join(repo, 'tools', 'e2e', 'scenarios', 'settings');
  for (const code of ['de', 'es', 'fr', 'ja', 'ko', 'vi', 'zh']) {
    const { default: scenario } = await import(pathToFileURL(path.join(dir, `language-${code}.mjs`)).href);
    assert.equal(scenario.ownPage, true, code);
  }
  const { default: about } = await import(pathToFileURL(path.join(dir, 'page-about-tab.mjs')).href);
  assert.equal(about.ownPage, false);
});
