// delivery/url-names-content: every object's URL names its content (the first 12 hex digits of its SHA-256 before the extension), so a URL that is cached as immutable
// can only ever hold the bytes it names. Checked on the manifest's references (no request).
import { defineScenario } from '../../lib/scenario.mjs';
import { bundle } from '../../lib/delivery-tests.mjs';

export default defineScenario({
  id: 'delivery/url-names-content',
  covers: ['delivery/cache/url-names-content'],
  displays: ['4k-dpr1'],
  async run() {
    const refs = bundle().all.map((r) => r.ref);
    const bad = refs.filter((r) => !new RegExp(`\\.${r.sha256.slice(0, 12)}\\.[a-z0-9]+$`).test(r.url)).map((r) => r.url);
    // app/scripts/pack-assets.mjs:91,136,403 keys lazy files by path.basename(p, ext) + sha.slice(0, 12), so distinct guest paths with identical basename and bytes share one content-addressed URL; reject any URL mapped to two different SHA-256 hashes.
    const byUrl = new Map();
    const collisions = [];
    for (const r of refs) {
      const prev = byUrl.get(r.url);
      if (prev !== undefined && prev !== r.sha256) collisions.push(r.url);
      else byUrl.set(r.url, r.sha256);
    }
    return {
      ok: bad.length === 0 && collisions.length === 0,
      notes: [`${refs.length} refs (${byUrl.size} distinct URLs): the first 12 hex digits of the SHA-256 in ${refs.length - bad.length}; conflicting URL->SHA256 mappings: ${collisions.length}`],
      results: { checked: refs.length, distinctUrls: byUrl.size, bad: bad.slice(0, 10), badCount: bad.length, collisions: collisions.slice(0, 10), collisionCount: collisions.length },
    };
  },
});
