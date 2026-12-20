// windows/browser-preview-probe (Issue #2712): a probe, not a check, of where the Browser's Preview can be found. The list of sounds is a document of the Browser's face
// (iframe[data-ss-webview2], read from the same origin), and the Browser's own child windows are in the engine's window table. The steps are those of browser-list-diagnose:
// the Welcome is closed, the default project opens, the Browser is shown, and the page waits 10 s. Then three things are recorded in the same run (notes and results):
//   (a) the first row of the list (in the face's document): its descendants with no text name (tag, role, aria-label, title, class, svg, img and canvas counts, rectangle,
//       display state), before and after the pointer is over the row; and the elements that appear after the pointer is over the row;
//   (b) the Browser window (TSampleListForm): its child windows and their descendants (cls, label, vis, rectangle in guest px);
//   (c) a right-click on the first row: the new elements of the face (the menu-like ones are marked, with their text) and the new windows of the guest (the drop-downs are TQuickPopupMenuWindow);
//       then Escape closes them, and the state after each Escape is written.
// No record decides ok: ok is the engine's state only (engine-idle when the run starts and when it ends). A value that cannot be read is written as 確認できない.
import { POPUP, windowTable } from '../../lib/common.mjs';
import { absoluteRect, childrenOfClass, subtree } from '../../lib/dump.mjs';
import { closeWelcome, dismissProblems, noThanks, sleep, waitProjectOpen, waitStable } from '../../lib/flow.mjs';
import { defineScenario } from '../../lib/scenario.mjs';
import { BROWSER } from '../../lib/windows.mjs';

const FACE_ATTR = 'data-ss-webview2';
const SETTLE_MS = 10000;
const HOVER_MS = 1000;
const MENU_MS = 800;
const CHILD_LINES = 60;
const UNREAD = '確認できない';
const cut = (v, n = 200) => String(v ?? '').slice(0, n);
const centre = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
const fmtRect = (r) => (r ? `${r.x},${r.y} ${r.w}x${r.h}` : UNREAD);

/** one element of the face as a line: tag, id, role, aria-label, title, class, the drawn counts, the rectangle (CSS px of the page), the text and the display state */
const elLine = (d) => `${d.tag}${d.id ? `#${d.id}` : ''}${d.role ? ` role=${d.role}` : ''}${d.aria ? ` aria-label="${d.aria}"` : ''}${d.title ? ` title="${d.title}"` : ''}${d.cls ? ` class="${d.cls}"` : ''}, svg ${d.drawn.svg} img ${d.drawn.img} canvas ${d.drawn.canvas}, 矩形 ${fmtRect(d.rect)}（CSS px）${d.text ? `, 文字 "${d.text}"` : ''}, 状態 ${d.state}`;

/**
 * The face's document, read in the page (op: faces, row, mark, after, new). One function, because page.evaluate sends its source alone: its helpers are inside it.
 * row: the first row of the list = the first visible child of the largest group of same-tag siblings (the groups are returned, so the choice can be checked); it is kept for the later reads.
 * mark: the elements of the document now are the baseline of 'new' and 'after'. after: the row's descendants and the elements since the baseline. new: the elements since the baseline.
 */
const FACE_PROBE = ({ op, attr, idx }) => {
  const LIST = 40;
  const txt = (s, n = 80) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const r1 = (v) => Math.round(v * 10) / 10;
  const docOf = (f) => {
    try {
      return f.contentDocument ?? null;
    } catch {
      return null;
    }
  };
  const named = (e) => (e.textContent ?? '').trim() !== '' || (e.getAttribute('aria-label') ?? '') !== '' || (e.getAttribute('title') ?? '') !== '' || (e.getAttribute('alt') ?? '') !== '';
  const clsOf = (e) => txt(typeof e.className === 'string' ? e.className : e.getAttribute('class'), 80);
  const count = (e, sel) => (e.matches(sel) ? 1 : 0) + e.querySelectorAll(sel).length;
  const menuLike = (e) => /^(menu|dialog)$/.test(e.localName) || /^(menu|menuitem|menuitemcheckbox|menuitemradio|option|listbox|tooltip|dialog)$/.test(e.getAttribute('role') ?? '') || /menu/i.test(clsOf(e));
  const describe = (e, f, w) => {
    const fr = f.getBoundingClientRect();
    const r = e.getBoundingClientRect();
    const cs = w.getComputedStyle(e);
    const why = [];
    for (let x = e; x && x.nodeType === 1; x = x.parentElement) {
      if (w.getComputedStyle(x).display === 'none') {
        why.push('display:none');
        break;
      }
    }
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') why.push(`visibility:${cs.visibility}`);
    if (Number(cs.opacity) === 0) why.push('opacity:0');
    if (r.width === 0 || r.height === 0) why.push('矩形の幅か高さが 0');
    return {
      tag: e.localName,
      id: txt(e.id, 40),
      role: e.getAttribute('role') ?? '',
      aria: txt(e.getAttribute('aria-label'), 80),
      title: txt(e.getAttribute('title'), 80),
      cls: clsOf(e),
      text: txt(e.textContent, 60),
      named: named(e),
      menuLike: menuLike(e),
      drawn: { svg: count(e, 'svg'), img: count(e, 'img'), canvas: count(e, 'canvas') },
      rect: { x: r1(fr.left + f.clientLeft + r.left), y: r1(fr.top + f.clientTop + r.top), w: r1(r.width), h: r1(r.height) },
      state: why.length ? why.join(', ') : 'shown',
    };
  };
  const groupsOf = (d) => {
    const out = [];
    for (const p of d.querySelectorAll('*')) {
      if (p.children.length < 2) continue;
      const by = new Map();
      for (const k of p.children) {
        const key = `${k.localName}|${k.getAttribute('role') ?? ''}`;
        by.set(key, [...(by.get(key) ?? []), k]);
      }
      for (const [key, list] of by) {
        const vis = list.filter((k) => {
          const r = k.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (list.length < 2 || vis.length < 2) continue;
        out.push({ parent: `${p.localName}${p.id ? `#${txt(p.id, 40)}` : ''} class "${clsOf(p)}"`, key, count: list.length, visible: vis.length, first: vis[0] });
      }
    }
    return out.sort((a, b) => b.visible - a.visible);
  };
  const subOf = (row, f, w) => {
    const all = Array.from(row.querySelectorAll('*'));
    const un = all.filter((e) => !named(e));
    return { total: all.length, unnamedTotal: un.length, unnamed: un.slice(0, LIST).map((e) => describe(e, f, w)) };
  };
  const summary = (els, f, w, row) => {
    const items = els.map((e) => ({ ...describe(e, f, w), inRow: row ? row.contains(e) : false }));
    return {
      total: items.length,
      unnamed: items.filter((x) => !x.named).length,
      inRow: items.filter((x) => x.inRow).length,
      menuLike: items.filter((x) => x.menuLike).length,
      menuShown: items.filter((x) => x.menuLike && x.state === 'shown').length,
      shown: items.filter((x) => x.state === 'shown').length,
      list: items.slice(0, LIST),
    };
  };
  const faces = Array.from(document.querySelectorAll(`iframe[${attr}]`));
  if (op === 'faces') {
    return faces.map((f, i) => {
      const r = f.getBoundingClientRect();
      const d = docOf(f);
      return {
        index: i,
        id: f.getAttribute('data-ss-webview2-id'),
        src: f.getAttribute('src'),
        rect: { x: r1(r.left), y: r1(r.top), w: r1(r.width), h: r1(r.height) },
        reachable: d !== null,
        location: d ? txt(d.location?.href, 160) : null,
        elements: d ? d.querySelectorAll('*').length : null,
      };
    });
  }
  const f = faces[idx] ?? null;
  const d = f ? docOf(f) : null;
  if (!d || !d.defaultView) return { reachable: false };
  const w = d.defaultView;
  const elements = () => Array.from(d.querySelectorAll('*'));
  if (op === 'row') {
    w.__e2eProbeSeen = new WeakSet(elements());
    const groups = groupsOf(d);
    if (groups.length === 0) {
      return { reachable: true, found: false, elements: elements().length, bodyTop: d.body ? Array.from(d.body.children).slice(0, 12).map((e) => describe(e, f, w)) : [] };
    }
    const row = groups[0].first;
    w.__e2eProbeRow = row;
    return {
      reachable: true,
      found: true,
      elements: elements().length,
      groups: groups.slice(0, 3).map((g) => ({ parent: g.parent, key: g.key, count: g.count, visible: g.visible })),
      row: describe(row, f, w),
      sub: subOf(row, f, w),
    };
  }
  if (op === 'mark') {
    w.__e2eProbeSeen = new WeakSet(elements());
    return { reachable: true, elements: elements().length };
  }
  if (op === 'after') {
    const seen = w.__e2eProbeSeen ?? new WeakSet();
    const row = w.__e2eProbeRow && w.__e2eProbeRow.isConnected ? w.__e2eProbeRow : null;
    const hovered = Array.from(d.querySelectorAll(':hover'));
    const fresh = elements().filter((e) => !seen.has(e));
    return {
      reachable: true,
      rowLive: row !== null,
      row: row ? describe(row, f, w) : null,
      rowHovered: row ? hovered.some((h) => row.contains(h)) : null,
      sub: row ? subOf(row, f, w) : null,
      hovered: { total: hovered.length, list: hovered.slice(0, 10).map((e) => describe(e, f, w)) },
      fresh: summary(fresh, f, w, row),
    };
  }
  if (op === 'new') {
    const seen = w.__e2eProbeSeen ?? new WeakSet();
    const fresh = elements().filter((e) => !seen.has(e));
    return { reachable: true, ...summary(fresh, f, w, w.__e2eProbeRow ?? null) };
  }
  return null;
};

const elLines = (items, indent = '   ') => items.map((e, i) => `${indent}${i + 1}: ${elLine(e)}`);

export default defineScenario({
  id: 'windows/browser-preview-probe',
  displays: ['4k-dpr1'],
  atStartup: true,
  needsMs: 340000,
  async run({ guest, page, log }) {
    const notes = [];
    const results = {};
    const sec = async (name, fn) => {
      try {
        return await fn();
      } catch (e) {
        notes.push(`${name}: 失敗（${cut(e?.message ?? e, 200)}）`);
        return null;
      }
    };
    const first = await waitStable(guest, 180000);
    notes.push(`起動: engine-idle に達した ${first.state === 'engine-idle'}（state ${first.state}、${first.waitedMs} ms）`);
    if (first.state !== 'engine-idle') return { ok: false, engineState: first.state, notes };
    await noThanks(guest);
    await closeWelcome(guest);
    const open = await waitProjectOpen(guest, first.title, 120000);
    notes.push(`既定のプロジェクト: opened ${open.opened}（${open.waitedMs} ms）、state ${open.state}`);
    await dismissProblems(guest);
    const shown = childrenOfClass(await windowTable(guest), [BROWSER]).some((c) => c.vis);
    notes.push(`Browser 窓（TSampleListForm）の表示: ${shown}`);
    await sleep(SETTLE_MS);

    const faces = (await sec('面の確認', () => page.evaluate(FACE_PROBE, { op: 'faces', attr: FACE_ATTR, idx: 0 }))) ?? [];
    const pick = faces.findIndex((x) => x.reachable);
    results.faces = faces;
    notes.push(`面（iframe[${FACE_ATTR}]）: ${faces.length} 件、文書に届く面 ${faces.filter((x) => x.reachable).length} 件（使う面: ${pick >= 0 ? `#${pick}` : 'なし'}）`);
    for (const x of faces) {
      notes.push(`   面 #${x.index}: id ${x.id ?? '（なし）'}、矩形 ${fmtRect(x.rect)}（CSS px）、文書 ${x.reachable ? `届く（${x.location}、要素 ${x.elements}）` : '届かない'}`);
    }

    // (a) the first row of the list, before and after the pointer is over it
    let row = null;
    results.rowA = null;
    if (pick >= 0) {
      results.rowA = await sec('(a)', async () => {
        await guest.move({ x: 1, y: 1 });
        await sleep(300);
        const base = await page.evaluate(FACE_PROBE, { op: 'row', attr: FACE_ATTR, idx: pick });
        if (!base.found) {
          notes.push(`(a) 先頭の行: 見つからない（面の文書に、同じ種類の子を 2 つ以上持つ要素が無い。要素 ${base.elements}）`);
          notes.push('   body の直下（先頭 12 件）:');
          notes.push(...elLines(base.bodyTop, '      '));
          return { found: false, bodyTop: base.bodyTop };
        }
        row = base.row;
        notes.push('(a) 一覧の候補（親ごとの同じ種類の子の並び、上位 3）:');
        for (const g of base.groups) notes.push(`   親 ${g.parent}、子 ${g.key}、件数 ${g.count}（見える ${g.visible}）`);
        notes.push(`(a) 先頭の行: ${elLine(row)}`);
        notes.push(`(a) 重ねる前: 行の子孫 ${base.sub.total} 件、文字で名付けられていない ${base.sub.unnamedTotal} 件（先頭 ${base.sub.unnamed.length} 件）`);
        notes.push(...elLines(base.sub.unnamed));
        const c = centre(row.rect);
        await guest.move(c);
        await sleep(HOVER_MS);
        const after = await page.evaluate(FACE_PROBE, { op: 'after', attr: FACE_ATTR, idx: pick });
        const sub = after.sub;
        notes.push(`(a) ポインタを (${c.x.toFixed(1)}, ${c.y.toFixed(1)}) に重ねて ${HOVER_MS} ms 後: 行 ${after.rowLive ? elLine(after.row) : '（行の要素が無くなった）'}`);
        notes.push(`(a) 重ねた後: 行の子孫 ${sub ? sub.total : UNREAD} 件、文字で名付けられていない ${sub ? sub.unnamedTotal : UNREAD} 件（先頭 ${sub ? sub.unnamed.length : 0} 件）、:hover の要素 ${after.hovered.total} 件（行の中の要素が :hover: ${after.rowHovered}）`);
        if (sub) notes.push(...elLines(sub.unnamed));
        notes.push(`(a) 重ねた後に新たに現れた要素（面の文書全体）: ${after.fresh.total} 件、文字で名付けられていない ${after.fresh.unnamed} 件、行の中 ${after.fresh.inRow} 件（先頭 ${after.fresh.list.length} 件）`);
        notes.push(...elLines(after.fresh.list));
        notes.push(`(a) :hover の要素（先頭 ${after.hovered.list.length} 件、祖先を含む）:`);
        notes.push(...elLines(after.hovered.list));
        return { found: true, groups: base.groups, row, before: base.sub, pointer: c, after };
      });
    } else {
      notes.push('(a) 先頭の行: 面が文書に届かないため、記録しない');
    }

    // (b) the Browser window: its child windows and their descendants
    results.browser = await sec('(b)', async () => {
      const t = await windowTable(guest);
      const browsers = childrenOfClass(t, [BROWSER]);
      notes.push(`(b) Browser 窓（TSampleListForm）: ${browsers.length} 件（表示中 ${browsers.filter((c) => c.vis).length} 件）`);
      const b = browsers.find((c) => c.vis) ?? browsers[0] ?? null;
      if (!b) {
        notes.push('(b) Browser 窓が無いため、子窓は記録しない');
        return { browsers: 0, children: [] };
      }
      const direct = t.children.filter((c) => c.parent === b.lid);
      const all = subtree(t, b.lid);
      notes.push(`(b) 記録の対象 lid ${b.lid}: 直下の子窓 ${direct.length} 件、子孫を含む ${all.length} 件（先頭 ${Math.min(all.length, CHILD_LINES)} 件）`);
      const children = all.slice(0, CHILD_LINES).map((c) => {
        const r = absoluteRect(t, c.lid);
        return { lid: c.lid, parent: c.parent, direct: c.parent === b.lid, cls: c.cls, label: c.text, vis: c.vis, rectGuestPx: r };
      });
      for (const c of children) {
        notes.push(`   子窓 lid ${c.lid} 親 ${c.parent}${c.direct ? '（直下）' : ''} cls ${c.cls} label "${c.label}" vis ${c.vis} 矩形 ${c.rectGuestPx ? fmtRect(c.rectGuestPx) : UNREAD}（guest px）`);
      }
      return { browsers: browsers.length, lid: b.lid, direct: direct.length, descendants: all.length, children };
    });

    // (c) a right-click on the first row: the face's new elements and the guest's new windows; then Escape
    if (row && pick >= 0) {
      results.rightClick = await sec('(c)', async () => {
        const beforeT = await windowTable(guest);
        await page.evaluate(FACE_PROBE, { op: 'mark', attr: FACE_ATTR, idx: pick });
        const c = centre(row.rect);
        await guest.move(c);
        await guest.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'right', buttons: 2, clickCount: 1, pointerType: 'mouse' });
        await sleep(1000);
        await guest.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'right', buttons: 0, clickCount: 1, pointerType: 'mouse' });
        await sleep(MENU_MS);
        const menu = await page.evaluate(FACE_PROBE, { op: 'new', attr: FACE_ATTR, idx: pick });
        const afterT = await windowTable(guest);
        const newTop = afterT.top.filter((w) => !beforeT.top.some((b) => b.lid === w.lid));
        const newChildren = afterT.children.filter((x) => !beforeT.children.some((b) => b.lid === x.lid));
        const pops = newTop.filter((w) => w.cls === POPUP);
        notes.push(`(c) 先頭の行を右クリック（${c.x.toFixed(1)}, ${c.y.toFixed(1)}）: 面の新しい要素 ${menu.total} 件（メニュー系 ${menu.menuLike} 件、表示中 ${menu.shown} 件、文字で名付けられていない ${menu.unnamed} 件、先頭 ${menu.list.length} 件）`);
        notes.push(...elLines(menu.list));
        notes.push(`(c) ゲストの新しい窓: 上位 ${newTop.length} 件（うち POPUP ${pops.length} 件）、子窓 ${newChildren.length} 件`);
        for (const w of newTop) notes.push(`   上位 lid ${w.lid} cls ${w.cls} title "${w.title}" 矩形 ${w.x},${w.y} ${w.w}x${w.h}（guest px）`);
        for (const x of newChildren) {
          const r = absoluteRect(afterT, x.lid);
          notes.push(`   子窓 lid ${x.lid} 親 ${x.parent} cls ${x.cls} label "${x.text}" vis ${x.vis} 矩形 ${r ? fmtRect(r) : UNREAD}（guest px）`);
        }
        const openNow = async () => {
          const t = await windowTable(guest);
          const left = t.top.filter((w) => w.cls === POPUP && !beforeT.top.some((b) => b.lid === w.lid)).length;
          const m = await page.evaluate(FACE_PROBE, { op: 'new', attr: FACE_ATTR, idx: pick });
          return { pops: left, menuShown: m.menuShown ?? 0 };
        };
        const escapes = [];
        for (let i = 0; i < 3; i++) {
          if (i === 1) await guest.focusDesktop();
          await guest.escape();
          await sleep(600);
          const o = await openNow();
          escapes.push({ round: i + 1, afterDesktopFocus: i === 1, pops: o.pops, menuShown: o.menuShown });
          notes.push(`(c) Escape ${i + 1} 回目${i === 1 ? '（デスクトップへ焦点を移してから）' : ''}の後: 新しい POPUP 窓 ${o.pops} 件、面の新しいメニュー要素（表示中）${o.menuShown} 件`);
          if (o.pops === 0 && o.menuShown === 0) break;
        }
        return {
          face: { total: menu.total, unnamed: menu.unnamed, menuLike: menu.menuLike, shown: menu.shown, list: menu.list },
          windows: { newTop: newTop.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title, rect: { x: w.x, y: w.y, w: w.w, h: w.h } })), newChildren: newChildren.length, popups: pops.length },
          escapes,
        };
      });
    } else {
      notes.push('(c) 先頭の行が無いため、右クリックは行わない');
    }

    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
    notes.push(`終わり: engine ${end.state}`);
    log(`faces ${faces.length}, row ${row ? 'found' : 'not found'}, browser children ${results.browser?.children?.length ?? UNREAD}, engine ${end.state}`);
    return { ok: first.state === 'engine-idle' && end.state === 'engine-idle', engineState: end.state, notes, results };
  },
});
