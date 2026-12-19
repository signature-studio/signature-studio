// The pure rules of the live crawl of the operation tree (Issue #2519): which new drop-down is a sub-menu, and the rows of a crawl's snapshot. No imports: op-tree.mjs
// (its --crawl mode) and inventory.mjs (crawlTree, walkDropDowns) both use them, so this file must not import either (a cycle would wait on a top-level await).
const ROOT = 'root';
/** the sub-menu rule (subMenuPop): the overlap with the parent drop-down, and the bar's bottom edge's tolerance (guest px) */
const SUB_OVERLAP_PX = 8;
export const BAR_EDGE_PX = 4;

/**
 * the sub-menu among the new drop-downs after an ArrowRight on an item of the drop-down `rect`: the newest drop-down that opens to its right (its left edge at the
 * rectangle's right edge, less an overlap of 8 px). A drop-down on the bar's bottom edge (barBottom: a menu label's own drop-down, which the keyboard may open
 * from a leaf) is not one. null when there is none.
 */
export function subMenuPop(pops, rect, barBottom = null) {
  const subs = pops.filter((p) => p.x >= rect.x + rect.w - SUB_OVERLAP_PX && (barBottom === null || Math.abs(p.y - barBottom) > BAR_EDGE_PX));
  return subs.sort((a, b) => b.lid - a.lid)[0] ?? null;
}

/**
 * the rows of a live crawl (the roots of inventory.mjs crawlTree: { id, kind, name, feature, drops }; a drop is { path, n, pre }, the item numbers from its root).
 * An item that has a drop-down under it (the drop's path plus the item) is a submenu; any other item is an action, named by its feature (`menus/item/<label>-j-k`,
 * as menuPath names it) for a menu, and not named for a right-click menu (it has no table row). A drop whose count failed (n null) names no item.
 */
export function crawlTreeRows(roots) {
  const rows = [{ id: ROOT, parent: '', kind: 'root', name: 'FL main form', feature: '', source: 'crawl', how: 'live crawl', nameSource: 'index' }];
  for (const r of roots) {
    rows.push({ id: r.id, parent: ROOT, kind: r.kind, name: r.name, feature: '', source: 'crawl', how: 'live crawl', nameSource: 'index' });
    const walked = new Set(r.drops.map((d) => d.path.join('/')));
    for (const d of r.drops) {
      if (d.n === null) continue;
      const base = d.path.reduce((id, j) => `${id}/${j}`, r.id);
      const name = [r.name, ...d.path.map((j) => `#${j}`)].join(' > ');
      for (let j = 1; j <= d.n; j++) {
        const sub = walked.has([...d.path, j].join('/'));
        const feature = r.feature && !sub ? `${r.feature}-${[...d.path, j].join('-')}` : '';
        rows.push({
          id: `${base}/${j}`,
          parent: base,
          kind: sub ? 'submenu' : 'action',
          name: `${name} > #${j}`,
          feature,
          source: 'crawl',
          how: `Down x ${j - (d.pre ? 1 : 0)} from its drop-down, ArrowRight; ${d.n} items${d.pre ? ' (pre)' : ''}`,
          nameSource: 'index',
        });
      }
    }
  }
  return rows;
}
