import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { lazyStartGate } from '../../src/bundle/lazy-start.ts';

const REPO = process.env.APP_REPO_ROOT || path.resolve(__dirname, '../../..');

describe("lazyStartGate: the background downloads of the lazy files begin at the engine's start (Issue #2501, L-035)", () => {
  it('they begin before the first idle: the engine starts, the downloads begin, then the engine reaches its first idle', () => {
    const events: string[] = [];
    const step = lazyStartGate(() => events.push('downloads begin'));
    events.push('engine started');
    step('started');
    events.push('first idle');
    step('first-idle');
    expect(events).toEqual(['engine started', 'downloads begin', 'first idle']);
  });

  it('the first idle alone does not begin them, and a start that comes later begins them', () => {
    const begin = vi.fn();
    const step = lazyStartGate(begin);
    step('first-idle');
    expect(begin).not.toHaveBeenCalled();
    step('started');
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it('they begin once: a second start does not begin them again', () => {
    const begin = vi.fn();
    const step = lazyStartGate(begin);
    step('started');
    step('started');
    step('first-idle');
    expect(begin).toHaveBeenCalledTimes(1);
  });
});

describe("main.ts wires the start at the engine's start and keeps it out of the first idle (Issue #2501)", () => {
  const src = fs.readFileSync(path.join(REPO, 'app/src/main.ts'), 'utf8');
  const idleBody = src.slice(src.indexOf('  idle(m) {'), src.indexOf('  resume(m) {'));

  it('GUARD: boot begins the lazy downloads right after the engine is started (client.start), before the first idle', () => {
    expect(src).toMatch(/client\.start\(\);\s*lazyStep\('started'\);/);
    expect(src.match(/lazyStep\('/g)).toHaveLength(1);
  });

  it('GUARD: the first idle runs only the OPFS clean-up, not the start of the downloads', () => {
    expect(idleBody).toContain('runPendingAssetsCleanup();');
    expect(idleBody).not.toMatch(/lazyStep|startLazy/);
  });
});
