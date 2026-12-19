// plugins/plugin-database-count: the Plugin database's Installed listing gives a count (the engine's enum-dir line: the number of names it returned), and the names: the rows drawn under Installed (named: each built-in plugin of lift/plugins/).
// The engine writes the Installed folder's listing (enum-dir, and enum-dir-entries for its names) each time the Plugin database is opened (ss_vfs_note_plugin_database, Issue #2407) and each time the Browser lists it (ss_vfs.c note_listing). The count is read from the page's log (databaseLines, Issue #1550).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineScenario } from '../../lib/scenario.mjs';
import { databaseLines, installedCount, installedRowsShown, openPluginDatabase } from '../../lib/plugins.mjs';
import { builtinPlugins } from '../smoke/plugin-database-lists-builtins.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

export default defineScenario({
  id: 'plugins/plugin-database-count',
  covers: ['plugins/list/plugin-database-entries'],
  async run({ guest }) {
    const db = await openPluginDatabase(guest);
    if (!db.opened) return { ok: false, notes: [`the picker did not open (${db.error})`] };
    const lines = await databaseLines(guest);
    const count = installedCount(lines);
    const expected = builtinPlugins(repo).map((p) => p.name);
    const rows = await installedRowsShown(guest);
    const named = Object.fromEntries(expected.map((n) => [n, rows]));
    return {
      ok: count !== null,
      engineState: (await guest.state())?.state ?? null,
      notes: [`Installed listing count: ${count ?? 'none in the engine log'} (lift/plugins: ${expected.length}); rows drawn under Installed: ${rows}`],
      results: { count, expected: expected.length, named },
    };
  },
});
