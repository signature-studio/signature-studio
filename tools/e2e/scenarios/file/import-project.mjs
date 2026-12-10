// file/import-project (Issue #1657): File > Import (File's item #10) opens its sub-menu; each of its rows is chosen, and the box the row opens is read: the file types the engine
// asked for (its filters, the engine's own request). The row that asks for project types only (*.flp, no MIDI) gets the demo project NewStuff (the file area's demo, as
// file/demo-newstuff); the box closes and the engine stays idle. No row asks for project types only in a build without the project item: then no project is given, and the
// scenario does not pass (no mark; the failure is reported).
import { defineScenario } from '../../lib/scenario.mjs';
import { dataPath, importCase } from '../../lib/file.mjs';

const PROJECT = /\.flp\b/i;
const MIDI = /\.mid/i;

export default defineScenario({
  id: 'file/import-project',
  covers: ['file/import/project'],
  async run(ctx) {
    const file = dataPath(ctx.repo, 'Data\\Demo projects\\NewStuff.flp');
    const r = await importCase(ctx, { want: (f) => f.some(([, p]) => PROJECT.test(p)) && !f.some(([, p]) => MIDI.test(p)), file });
    const g = r.given;
    const ok = g !== null && g.given === true && g.gone === true && r.state === 'engine-idle';
    return {
      ok,
      engineState: r.state,
      notes: [
        `File > Import: sub-menu ${r.sub.w}x${r.sub.h}, ${r.sub.rows} row(s); ${r.seen.join('; ') || 'no row was chosen'}`,
        g ? `the demo project NewStuff given ${g.given}; the box closed ${g.gone}` : 'no row asks for project types only, so no project is given',
        `windows left open ${r.left}; state ${r.state}`,
      ],
      results: { rows: r.sub.rows, given: g ? g.given : false, gone: g ? g.gone : null },
    };
  },
});
