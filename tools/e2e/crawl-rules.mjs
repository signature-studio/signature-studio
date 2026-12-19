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
 * the rows of a live crawl (the roots of inventory.mjs crawlTree: { id, kind, name, feature, itemFeature, drops }; a drop is { path, n, pre }, the item numbers from
 * its root). A root's own operation is its feature (`menus/menu/<label>`, `windows/popup/right-click-<name>`), kept as the action `<id>/open` under it. An item
 * that has a drop-down under it (the drop's path plus the item) is a submenu, and its operation is the action `<id>/open` under it, as generateTree keeps it; any
 * other item is an action. An item is named by its feature (`<itemFeature>-j-k`, as menuPath names it) when its root has an itemFeature, which a right-click menu
 * has not (it has no table row). A drop whose count failed (n null) names no item.
 */
export function crawlTreeRows(roots) {
  const rows = [{ id: ROOT, parent: '', kind: 'root', name: 'FL main form', feature: '', source: 'crawl', how: 'live crawl', nameSource: 'index' }];
  const row = (id, parent, kind, name, feature, how) => ({ id, parent, kind, name, feature, source: 'crawl', how, nameSource: 'index' });
  for (const r of roots) {
    rows.push(row(r.id, ROOT, r.kind, r.name, '', 'live crawl'));
    if (r.feature) rows.push(row(`${r.id}/open`, r.id, 'action', r.name, r.feature, 'live crawl'));
    const walked = new Set(r.drops.map((d) => d.path.join('/')));
    for (const d of r.drops) {
      if (d.n === null) continue;
      const base = d.path.reduce((id, j) => `${id}/${j}`, r.id);
      const name = [r.name, ...d.path.map((j) => `#${j}`)].join(' > ');
      for (let j = 1; j <= d.n; j++) {
        const path = [...d.path, j];
        const id = `${base}/${j}`;
        const feature = r.itemFeature ? `${r.itemFeature}-${path.join('-')}` : '';
        const how = `Down x ${j - (d.pre ? 1 : 0)} from its drop-down, ArrowRight; ${d.n} items${d.pre ? ' (pre)' : ''}`;
        if (!walked.has(path.join('/'))) {
          rows.push(row(id, base, 'action', `${name} > #${j}`, feature, how));
          continue;
        }
        rows.push(row(id, base, 'submenu', `${name} > #${j}`, '', how));
        if (feature) rows.push(row(`${id}/open`, id, 'action', `${name} > #${j}`, feature, how));
      }
    }
  }
  return rows;
}
