// delivery/br-decodes-to-raw: every stored brotli object of the bundle (the start-up assets and the lazy files), read through the Worker, is the file on disk (its SHA-256 and size),
// has the Content-Type and Content-Encoding of its reference, and decoded it is the bytes the manifest names (the SHA-256 and the size of the raw file). So the compression is lossless for every object.
import fs from 'node:fs';
import { defineScenario } from '../../lib/scenario.mjs';
import { brFileOf, bundle, storedBodyProblems, storedBytesOf } from '../../lib/delivery-tests.mjs';

export default defineScenario({
  id: 'delivery/br-decodes-to-raw',
  covers: ['delivery/compression/br-decodes-to-raw', 'delivery/compression/body-is-stored-bytes'],
  displays: ['4k-dpr1'],
  async run() {
    const refs = bundle().all;
    const bad = [];
    let bytes = 0;
    for (const { ref, name } of refs) {
      const s = await storedBytesOf(ref);
      bytes += ref.size;
      const problems = storedBodyProblems(ref, s, fs.readFileSync(brFileOf(ref)));
      if (problems.length) bad.push({ name, problems });
    }
    return { ok: bad.length === 0, notes: [`${refs.length} objects (${bytes} decoded bytes): the stored body is the file, and decoded it has the manifest's SHA-256 and size on ${refs.length - bad.length}`], results: { checked: refs.length, decodedBytes: bytes, bad: bad.slice(0, 10), badCount: bad.length } };
  },
});
