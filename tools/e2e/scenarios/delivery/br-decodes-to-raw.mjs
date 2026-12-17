// delivery/br-decodes-to-raw: every stored brotli object of the bundle (the start-up assets and the lazy files), read through the Worker, is the file on disk (its SHA-256 and size),
// has the Content-Type and Content-Encoding of its reference, and decoded it is the bytes the manifest names (the SHA-256 and the size of the raw file). So the compression is lossless for every object.
import fs from 'node:fs';
import { defineScenario } from '../../lib/scenario.mjs';
import { brFileOf, bundle, storedBodyProblemsAsync, storedBytesOf } from '../../lib/delivery-tests.mjs';

export default defineScenario({
  id: 'delivery/br-decodes-to-raw',
  covers: ['delivery/compression/br-decodes-to-raw', 'delivery/compression/body-is-stored-bytes'],
  displays: ['4k-dpr1'],
  async run() {
    const refs = bundle().all;
    const bad = [];
    let bytes = 0;
    let next = 0;
    const lane = async () => {
      while (next < refs.length) {
        const { ref, name } = refs[next++];
        const [s, disk] = await Promise.all([storedBytesOf(ref), fs.promises.readFile(brFileOf(ref))]);
        bytes += ref.size;
        const problems = await storedBodyProblemsAsync(ref, s, disk);
        if (problems.length) bad.push({ name, problems });
      }
    };
    const concurrency = Math.max(1, Math.min(4, refs.length));
    await Promise.all(Array.from({ length: concurrency }, () => lane()));
    return { ok: bad.length === 0, notes: [`${refs.length} objects (${bytes} decoded bytes): the stored body is the file, and decoded it has the manifest's SHA-256 and size on ${refs.length - bad.length}`], results: { checked: refs.length, decodedBytes: bytes, bad: bad.slice(0, 10), badCount: bad.length } };
  },
});
