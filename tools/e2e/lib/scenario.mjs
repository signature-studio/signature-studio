// The scenario registry (Issue #1485). A scenario is a file of tools/e2e/scenarios/<area>/ that default-exports defineScenario({...}); run.mjs finds the files itself.
// No browser or page needed, so unit tests (tools/e2e/test) and --list can load scenario metadata and gating pins without Playwright.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const AREAS = ['page', 'input', 'file', 'menus', 'windows', 'audio', 'settings', 'plugins', 'topbar', 'resilience', 'visual', 'perf', 'delivery'];
/** Promoted 100%-unmarked E2E areas that execute and gate inside Tier-1 `smoke` runs (S-05). */
export const PROMOTED_GATING_AREAS = Object.freeze(['delivery', 'page']);
export const GATING_AREAS = Object.freeze(['smoke', 'regression', ...PROMOTED_GATING_AREAS]);
export const DEFAULT_DISPLAYS = ['4k-dpr1', '4k-random'];
const SCENARIO_ID = /^([a-z]+)\/([a-z0-9][a-z0-9-]*)$/;
const FEATURE_ID = /^([a-z]+)\/[^/\s]+\/[^/\s]+$/;
const MARK = /^#\d+$/;

/** one mark: `#<Issue の番号>` or 'new' (a defect found by this scenario, not yet an Issue) */
const oneMark = (m) => {
  if (m === 'new' || (typeof m === 'string' && MARK.test(m))) return m;
  throw new Error(`expectFail ${JSON.stringify(m)}: use null, '#<Issue の番号>', 'new' or a list of them`);
};

/** the mark of a known defect: null (none), one mark, or a list of marks (a scenario with two known defects: each one is a mark) */
export function checkMark(expectFail) {
  if (expectFail === null || expectFail === undefined) return null;
  if (Array.isArray(expectFail)) {
    if (expectFail.length === 0) throw new Error('expectFail: an empty list (use null)');
    return expectFail.map(oneMark);
  }
  return oneMark(expectFail);
}

/** a scenario's marks as a list: none (null), one mark, or a list of marks */
export const marksOf = (e) => (e === null || e === undefined ? [] : [e].flat());

/** Locked required membership & exact file-path pins for gating smoke (17), regression (25), delivery (47), and page (84) sets on main (C-03, S-05).
 *  Prevents dropping OR substituting a different file under a required gating scenario name,
 *  while still permitting new unmarked scenarios (e.g. r26+). */
export const REQUIRED_GATING_SCENARIOS = Object.freeze({
  smoke: Object.freeze({
    'start-welcome-default': 'tools/e2e/scenarios/smoke/start-welcome-default.mjs',
    'welcome-close-stability': 'tools/e2e/scenarios/smoke/welcome-close-stability.mjs',
    'opfs-file-open': 'tools/e2e/scenarios/smoke/opfs-file-open.mjs',
    'knob-right-click-permissions': 'tools/e2e/scenarios/smoke/knob-right-click-permissions.mjs',
    'knob-left-drag': 'tools/e2e/scenarios/smoke/knob-left-drag.mjs',
    'playlist-drag': 'tools/e2e/scenarios/smoke/playlist-drag.mjs',
    'file-open-demo': 'tools/e2e/scenarios/smoke/file-open-demo.mjs',
    'cursor-size': 'tools/e2e/scenarios/smoke/cursor-size.mjs',
    'plugin-manager-opens': 'tools/e2e/scenarios/smoke/plugin-manager-opens.mjs',
    'control-creator-opens': 'tools/e2e/scenarios/smoke/control-creator-opens.mjs',
    'plugin-database-lists-builtins': 'tools/e2e/scenarios/smoke/plugin-database-lists-builtins.mjs',
    'plugin-database-rows-drawn': 'tools/e2e/scenarios/smoke/plugin-database-rows-drawn.mjs',
    'page-chrome': 'tools/e2e/scenarios/smoke/page-chrome.mjs',
    'context-menu-none': 'tools/e2e/scenarios/smoke/context-menu-none.mjs',
    'clipboard-load-permission': 'tools/e2e/scenarios/smoke/clipboard-load-permission.mjs',
    'clipboard-no-toast': 'tools/e2e/scenarios/smoke/clipboard-no-toast.mjs',
    'first-paint-complete': 'tools/e2e/scenarios/smoke/first-paint-complete.mjs',
  }),
  regression: Object.freeze({
    'hidpi-edge-and-text': 'tools/e2e/scenarios/regression/r01-hidpi-edge-and-text.mjs',
    'browser-sounds-stacking': 'tools/e2e/scenarios/regression/r02-browser-sounds-stacking.mjs',
    'open-demo-project': 'tools/e2e/scenarios/regression/r03-open-demo-project.mjs',
    'clipboard-copy': 'tools/e2e/scenarios/regression/r04-clipboard-copy.mjs',
    'clipboard-paste': 'tools/e2e/scenarios/regression/r05-clipboard-paste.mjs',
    'clipboard-permission-knob': 'tools/e2e/scenarios/regression/r06-clipboard-permission-knob.mjs',
    'topbar-numbers': 'tools/e2e/scenarios/regression/r07-topbar-numbers.mjs',
    'cursor-window-edge': 'tools/e2e/scenarios/regression/r08-cursor-window-edge.mjs',
    'cursor-pencil-mode': 'tools/e2e/scenarios/regression/r09-cursor-pencil-mode.mjs',
    'theme-switch-all-13': 'tools/e2e/scenarios/regression/r10-theme-switch-all-13.mjs',
    'language-switch-all-7': 'tools/e2e/scenarios/regression/r11-language-switch-all-7.mjs',
    'recent-persists': 'tools/e2e/scenarios/regression/r12-recent-persists.mjs',
    'settings-general-scroll': 'tools/e2e/scenarios/regression/r13-settings-general-scroll.mjs',
    'chord-progression-start': 'tools/e2e/scenarios/regression/r14-chord-progression-start.mjs',
    'riff-machine-open': 'tools/e2e/scenarios/regression/r15-riff-machine-open.mjs',
    'topbar-menu-value': 'tools/e2e/scenarios/regression/r16-topbar-menu-value.mjs',
    'mouse-1000hz-no-dropout': 'tools/e2e/scenarios/regression/r17-mouse-1000hz-no-dropout.mjs',
    'startup-no-dropout-10s': 'tools/e2e/scenarios/regression/r18-startup-no-dropout-10s.mjs',
    'drag-responsiveness': 'tools/e2e/scenarios/regression/r19-drag-responsiveness.mjs',
    'led-fade-cadence': 'tools/e2e/scenarios/regression/r20-led-fade-cadence.mjs',
    'welcome-ui-crash-crawl': 'tools/e2e/scenarios/regression/r21-welcome-ui-crash-crawl.mjs',
    'riff-notes-added': 'tools/e2e/scenarios/regression/r22-riff-notes-added.mjs',
    'mixer-fx-insert': 'tools/e2e/scenarios/regression/r23-mixer-fx-insert.mjs',
    'dwm-anim-pacing': 'tools/e2e/scenarios/regression/r24-dwm-anim-pacing.mjs',
    'control-creator-animate-cadence': 'tools/e2e/scenarios/regression/r25-control-creator-animate-cadence.mjs',
  }),
  delivery: Object.freeze({
    'delivery/access-bad-signature-refused': 'tools/e2e/scenarios/delivery/access-bad-signature-refused.mjs',
    'delivery/access-no-token-refused': 'tools/e2e/scenarios/delivery/access-no-token-refused.mjs',
    'delivery/access-proxy-token-passes': 'tools/e2e/scenarios/delivery/access-proxy-token-passes.mjs',
    'delivery/access-unknown-kid-refused': 'tools/e2e/scenarios/delivery/access-unknown-kid-refused.mjs',
    'delivery/access-valid-token': 'tools/e2e/scenarios/delivery/access-valid-token.mjs',
    'delivery/assets-accept-ranges-etag': 'tools/e2e/scenarios/delivery/assets-accept-ranges-etag.mjs',
    'delivery/assets-cache-immutable': 'tools/e2e/scenarios/delivery/assets-cache-immutable.mjs',
    'delivery/assets-cache-manifest': 'tools/e2e/scenarios/delivery/assets-cache-manifest.mjs',
    'delivery/assets-corp': 'tools/e2e/scenarios/delivery/assets-corp.mjs',
    'delivery/assets-no-transform': 'tools/e2e/scenarios/delivery/assets-no-transform.mjs',
    'delivery/assets-report-clean': 'tools/e2e/scenarios/delivery/assets-report-clean.mjs',
    'delivery/beacon-first-idle-form': 'tools/e2e/scenarios/delivery/beacon-first-idle-form.mjs',
    'delivery/beacon-known-keys': 'tools/e2e/scenarios/delivery/beacon-known-keys.mjs',
    'delivery/beacon-no-personal-field': 'tools/e2e/scenarios/delivery/beacon-no-personal-field.mjs',
    'delivery/beacon-post-accepted': 'tools/e2e/scenarios/delivery/beacon-post-accepted.mjs',
    'delivery/beacon-refuses-oversize': 'tools/e2e/scenarios/delivery/beacon-refuses-oversize.mjs',
    'delivery/beacon-refuses-wrong-type': 'tools/e2e/scenarios/delivery/beacon-refuses-wrong-type.mjs',
    'delivery/br-decodes-to-raw': 'tools/e2e/scenarios/delivery/br-decodes-to-raw.mjs',
    'delivery/conditional-etag-304': 'tools/e2e/scenarios/delivery/conditional-etag-304.mjs',
    'delivery/content-encoding-br': 'tools/e2e/scenarios/delivery/content-encoding-br.mjs',
    'delivery/document-coep': 'tools/e2e/scenarios/delivery/document-coep.mjs',
    'delivery/document-coop': 'tools/e2e/scenarios/delivery/document-coop.mjs',
    'delivery/document-privacy-headers': 'tools/e2e/scenarios/delivery/document-privacy-headers.mjs',
    'delivery/document-security-headers': 'tools/e2e/scenarios/delivery/document-security-headers.mjs',
    'delivery/engine-idle': 'tools/e2e/scenarios/delivery/engine-idle.mjs',
    'delivery/header-served-match': 'tools/e2e/scenarios/delivery/header-served-match.mjs',
    'delivery/lazy-after-engine-start': 'tools/e2e/scenarios/delivery/lazy-after-engine-start.mjs',
    'delivery/lazy-all-in-engine': 'tools/e2e/scenarios/delivery/lazy-all-in-engine.mjs',
    'delivery/lazy-all-sha256': 'tools/e2e/scenarios/delivery/lazy-all-sha256.mjs',
    'delivery/lazy-module-served': 'tools/e2e/scenarios/delivery/lazy-module-served.mjs',
    'delivery/manifest-root-equals-bundle': 'tools/e2e/scenarios/delivery/manifest-root-equals-bundle.mjs',
    'delivery/manifest-schema-valid': 'tools/e2e/scenarios/delivery/manifest-schema-valid.mjs',
    'delivery/manifest-served': 'tools/e2e/scenarios/delivery/manifest-served.mjs',
    'delivery/method-head-no-body': 'tools/e2e/scenarios/delivery/method-head-no-body.mjs',
    'delivery/method-post-405': 'tools/e2e/scenarios/delivery/method-post-405.mjs',
    'delivery/network-offline-after-start': 'tools/e2e/scenarios/delivery/network-offline-after-start.mjs',
    'delivery/network-offline-mid-start': 'tools/e2e/scenarios/delivery/network-offline-mid-start.mjs',
    'delivery/network-slow-start': 'tools/e2e/scenarios/delivery/network-slow-start.mjs',
    'delivery/path-bad-400': 'tools/e2e/scenarios/delivery/path-bad-400.mjs',
    'delivery/path-missing-404': 'tools/e2e/scenarios/delivery/path-missing-404.mjs',
    'delivery/pre-boot-bytes': 'tools/e2e/scenarios/delivery/pre-boot-bytes.mjs',
    'delivery/range-partial-206': 'tools/e2e/scenarios/delivery/range-partial-206.mjs',
    'delivery/range-unsatisfiable-416': 'tools/e2e/scenarios/delivery/range-unsatisfiable-416.mjs',
    'delivery/stored-copy-current': 'tools/e2e/scenarios/delivery/stored-copy-current.mjs',
    'delivery/url-names-content': 'tools/e2e/scenarios/delivery/url-names-content.mjs',
    'delivery/url-names-version': 'tools/e2e/scenarios/delivery/url-names-version.mjs',
    'delivery/wire-decoded-glue': 'tools/e2e/scenarios/delivery/wire-decoded-glue.mjs',
  }),
  page: Object.freeze({
    'page/beacon-accepted': 'tools/e2e/scenarios/page/beacon-accepted.mjs',
    'page/beacon-display-meter': 'tools/e2e/scenarios/page/beacon-display-meter.mjs',
    'page/beacon-first-idle': 'tools/e2e/scenarios/page/beacon-first-idle.mjs',
    'page/beacon-own-origin': 'tools/e2e/scenarios/page/beacon-own-origin.mjs',
    'page/beacon-periodic': 'tools/e2e/scenarios/page/beacon-periodic.mjs',
    'page/beacon-shape': 'tools/e2e/scenarios/page/beacon-shape.mjs',
    'page/beacon-size-limit': 'tools/e2e/scenarios/page/beacon-size-limit.mjs',
    'page/canvas-device-pixels': 'tools/e2e/scenarios/page/canvas-device-pixels.mjs',
    'page/canvas-fills-viewport': 'tools/e2e/scenarios/page/canvas-fills-viewport.mjs',
    'page/canvas-info-reports-ratio': 'tools/e2e/scenarios/page/canvas-info-reports-ratio.mjs',
    'page/canvas-no-scrollbars': 'tools/e2e/scenarios/page/canvas-no-scrollbars.mjs',
    'page/canvas-pointer-maps-guest': 'tools/e2e/scenarios/page/canvas-pointer-maps-guest.mjs',
    'page/canvas-size-matches-window': 'tools/e2e/scenarios/page/canvas-size-matches-window.mjs',
    'page/console-no-errors-idle': 'tools/e2e/scenarios/page/console-no-errors-idle.mjs',
    'page/console-warnings-bounded': 'tools/e2e/scenarios/page/console-warnings-bounded.mjs',
    'page/crisp-dpr-1-25': 'tools/e2e/scenarios/page/crisp-dpr-1-25.mjs',
    'page/crisp-dpr-1-5': 'tools/e2e/scenarios/page/crisp-dpr-1-5.mjs',
    'page/crisp-dpr-1-75': 'tools/e2e/scenarios/page/crisp-dpr-1-75.mjs',
    'page/crisp-dpr-1': 'tools/e2e/scenarios/page/crisp-dpr-1.mjs',
    'page/crisp-dpr-2-5': 'tools/e2e/scenarios/page/crisp-dpr-2-5.mjs',
    'page/crisp-dpr-2': 'tools/e2e/scenarios/page/crisp-dpr-2.mjs',
    'page/crisp-dpr-3': 'tools/e2e/scenarios/page/crisp-dpr-3.mjs',
    'page/crisp-random': 'tools/e2e/scenarios/page/crisp-random.mjs',
    'page/crisp-screen-pixels': 'tools/e2e/scenarios/page/crisp-screen-pixels.mjs',
    'page/dpr-change-back-to-start': 'tools/e2e/scenarios/page/dpr-change-back-to-start.mjs',
    'page/dpr-change-down-1-5': 'tools/e2e/scenarios/page/dpr-change-down-1-5.mjs',
    'page/dpr-change-keeps-drawing': 'tools/e2e/scenarios/page/dpr-change-keeps-drawing.mjs',
    'page/dpr-change-sweep': 'tools/e2e/scenarios/page/dpr-change-sweep.mjs',
    'page/dpr-change-up-2': 'tools/e2e/scenarios/page/dpr-change-up-2.mjs',
    'page/first-frame-drawn': 'tools/e2e/scenarios/page/first-frame-drawn.mjs',
    'page/focus-blur-then-focus': 'tools/e2e/scenarios/page/focus-blur-then-focus.mjs',
    'page/focus-desktop-takes-keys': 'tools/e2e/scenarios/page/focus-desktop-takes-keys.mjs',
    'page/focus-engine-keeps-running': 'tools/e2e/scenarios/page/focus-engine-keeps-running.mjs',
    'page/frame-no-black-in-windows': 'tools/e2e/scenarios/page/frame-no-black-in-windows.mjs',
    'page/fullscreen-release-restores': 'tools/e2e/scenarios/page/fullscreen-release-restores.mjs',
    'page/fullscreen-request': 'tools/e2e/scenarios/page/fullscreen-request.mjs',
    'page/fullscreen-toggle': 'tools/e2e/scenarios/page/fullscreen-toggle.mjs',
    'page/headers-csp': 'tools/e2e/scenarios/page/headers-csp.mjs',
    'page/headers-isolation': 'tools/e2e/scenarios/page/headers-isolation.mjs',
    'page/headers-manifest-cache': 'tools/e2e/scenarios/page/headers-manifest-cache.mjs',
    'page/headers-privacy': 'tools/e2e/scenarios/page/headers-privacy.mjs',
    'page/history-hash-back-forward': 'tools/e2e/scenarios/page/history-hash-back-forward.mjs',
    'page/history-navigate-back-forward': 'tools/e2e/scenarios/page/history-navigate-back-forward.mjs',
    'page/html-desktop-focusable': 'tools/e2e/scenarios/page/html-desktop-focusable.mjs',
    'page/html-no-data-image': 'tools/e2e/scenarios/page/html-no-data-image.mjs',
    'page/html-only-canvas': 'tools/e2e/scenarios/page/html-only-canvas.mjs',
    'page/html-status-line': 'tools/e2e/scenarios/page/html-status-line.mjs',
    'page/html-title': 'tools/e2e/scenarios/page/html-title.mjs',
    'page/module-audio-running': 'tools/e2e/scenarios/page/module-audio-running.mjs',
    'page/module-cursor-drawn': 'tools/e2e/scenarios/page/module-cursor-drawn.mjs',
    'page/module-delivery-manifest': 'tools/e2e/scenarios/page/module-delivery-manifest.mjs',
    'page/persist-reload-starts-again': 'tools/e2e/scenarios/page/persist-reload-starts-again.mjs',
    'page/picture-matches-canvas': 'tools/e2e/scenarios/page/picture-matches-canvas.mjs',
    'page/reload-20-times': 'tools/e2e/scenarios/page/reload-20-times.mjs',
    'page/reload-picture-after': 'tools/e2e/scenarios/page/reload-picture-after.mjs',
    'page/resize-engine-told': 'tools/e2e/scenarios/page/resize-engine-told.mjs',
    'page/resize-grow': 'tools/e2e/scenarios/page/resize-grow.mjs',
    'page/resize-min-limit': 'tools/e2e/scenarios/page/resize-min-limit.mjs',
    'page/resize-narrow': 'tools/e2e/scenarios/page/resize-narrow.mjs',
    'page/resize-picture-kept': 'tools/e2e/scenarios/page/resize-picture-kept.mjs',
    'page/resize-repeated': 'tools/e2e/scenarios/page/resize-repeated.mjs',
    'page/resize-shrink': 'tools/e2e/scenarios/page/resize-shrink.mjs',
    'page/resize-window-table': 'tools/e2e/scenarios/page/resize-window-table.mjs',
    'page/start-first-idle-seconds': 'tools/e2e/scenarios/page/start-first-idle-seconds.mjs',
    'page/start-reaches-idle': 'tools/e2e/scenarios/page/start-reaches-idle.mjs',
    'page/startup-fps-timeline': 'tools/e2e/scenarios/page/startup-fps-timeline.mjs',
    'page/startup-sequence': 'tools/e2e/scenarios/page/startup-sequence.mjs',
    'page/visibility-engine-keeps-running': 'tools/e2e/scenarios/page/visibility-engine-keeps-running.mjs',
    'page/visibility-hidden-then-visible': 'tools/e2e/scenarios/page/visibility-hidden-then-visible.mjs',
    'page/visibility-presents-resume': 'tools/e2e/scenarios/page/visibility-presents-resume.mjs',
    'page/webgl-gl-presenter': 'tools/e2e/scenarios/page/webgl-gl-presenter.mjs',
    'page/zoom-100': 'tools/e2e/scenarios/page/zoom-100.mjs',
    'page/zoom-110': 'tools/e2e/scenarios/page/zoom-110.mjs',
    'page/zoom-125': 'tools/e2e/scenarios/page/zoom-125.mjs',
    'page/zoom-150': 'tools/e2e/scenarios/page/zoom-150.mjs',
    'page/zoom-175': 'tools/e2e/scenarios/page/zoom-175.mjs',
    'page/zoom-200': 'tools/e2e/scenarios/page/zoom-200.mjs',
    'page/zoom-250': 'tools/e2e/scenarios/page/zoom-250.mjs',
    'page/zoom-300': 'tools/e2e/scenarios/page/zoom-300.mjs',
    'page/zoom-50': 'tools/e2e/scenarios/page/zoom-50.mjs',
    'page/zoom-67': 'tools/e2e/scenarios/page/zoom-67.mjs',
    'page/zoom-75': 'tools/e2e/scenarios/page/zoom-75.mjs',
    'page/zoom-90': 'tools/e2e/scenarios/page/zoom-90.mjs',
    'page/zoom-restart-notice': 'tools/e2e/scenarios/page/zoom-restart-notice.mjs',
  }),
});

/** Promoted-area scenarios explicitly deferred from Tier-1 smoke gating while preserving their strict assertions unmodified on main. */
export const DEFERRED_PROMOTED_SCENARIOS = Object.freeze({
  delivery: Object.freeze({}),
  page: Object.freeze({
    // Blocked on open Issue #1907 (A-01): same-origin /_wv2/ WebView2 proxy leaks __wv2_host and il-device-id cookies onto POST /__perf.
    'page/beacon-no-personal-data': 'tools/e2e/scenarios/page/beacon-no-personal-data.mjs',
    // File > New (newProject: true) opens trial TInAppShopForm WebView2 (Issue #1531), whose external redirect triggers Cloudflare /cdn-cgi/challenge-platform HTTP 404 (failedRequests/consoleErrors); keep strict assertion untouched until #1531 is fixed.
    'page/canvas-fills-after-reset': 'tools/e2e/scenarios/page/canvas-fills-after-reset.mjs',
    // MIN_WINDOWS=3 (3 full 1 s windows) sits on the warm-OPFS 4k-dpr1 boot-span boundary (~2.78-3.25 s); keep threshold strict until separately reviewed.
    'page/startup-splash-fps': 'tools/e2e/scenarios/page/startup-splash-fps.mjs',
  }),
});

/** Locked runtime allowlist of pre-existing gating suppressions on main (C-03, S-05).
 *  smoke, delivery, and page allow ZERO suppressions (not even 'new'); regression allows ONLY strict subsets of the pre-existing baseline below. */
export const GATING_ALLOWED_MARKS = Object.freeze({
  smoke: Object.freeze({}),
  regression: Object.freeze({
    'language-switch-all-7': Object.freeze({
      expectFail: Object.freeze(['#1395', 'new']),
      expectStop: Object.freeze(['#1395']),
    }),
  }),
  delivery: Object.freeze({}),
  page: Object.freeze({}),
});

/** Locked file-path & non-mark body SHA-256 pins for every allowlisted marked gating scenario (C-03).
 *  Prevents relabeling or rewriting a marked scenario's body while any expectFail/expectStop mark remains active. */
export const GATING_MARKED_FILES = Object.freeze({
  smoke: Object.freeze({}),
  regression: Object.freeze({
    'language-switch-all-7': Object.freeze({
      file: 'tools/e2e/scenarios/regression/r11-language-switch-all-7.mjs',
      bodySha256: 'c7ecdac3c58a910f4f573f36e68d611279793956ced20ac4e1b504e41e72353e',
    }),
  }),
  delivery: Object.freeze({}),
  page: Object.freeze({}),
});

const PURE_MARK_LINE_RE =
  /^\s*(?:['"`])?(?:expectFail|expectStop)(?:['"`])?\s*:\s*(?:null|['"](?:#\d+|new)['"]|\[\s*(?:['"](?:#\d+|new)['"](?:\s*,\s*['"](?:#\d+|new)['"])*,?\s*)?\])\s*,?\s*(?:\/\/.*)?$/;

/** Strips ONLY pure single-line expectFail/expectStop literal declarations so legitimate mark shrinking preserves bodySha256 while any body/import/code edit changes it. */
export function stripGatingMarkLines(src = '') {
  return String(src)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !PURE_MARK_LINE_RE.test(line))
    .join('\n');
}

function isMarkSubset(actual, allowed) {
  if (actual.length > allowed.length) return false;
  const counts = new Map();
  for (const m of allowed) counts.set(m, (counts.get(m) ?? 0) + 1);
  for (const m of actual) {
    const left = counts.get(m) ?? 0;
    if (left <= 0) return false;
    counts.set(m, left - 1);
  }
  return true;
}

/** Whether a scenario in a gating set (smoke / regression / promoted delivery & page) stays within the locked runtime suppression baseline. */
export function isAllowedGatingSuppression(area, name, expectFail, expectStop) {
  if (!Object.hasOwn(GATING_ALLOWED_MARKS, area)) return true;
  const ef = marksOf(expectFail);
  const es = marksOf(expectStop);
  if (ef.length === 0 && es.length === 0) return true;
  if (es.length > 0 && ef.length === 0) return false;
  const table = GATING_ALLOWED_MARKS[area];
  const spec = Object.hasOwn(table, name) ? table[name] : null;
  if (!spec) return false;
  return isMarkSubset(ef, spec.expectFail) && isMarkSubset(es, spec.expectStop);
}

/** Enforces locked runtime gating suppression limits, unique scenario names, and required set membership for gating sets. */
export function checkGatingMarks(set, scenarios, { requireAll = true } = {}) {
  if (!Object.hasOwn(REQUIRED_GATING_SCENARIOS, set)) return;
  const seen = new Set();
  for (const sc of scenarios) {
    const name = sc?.name ?? sc?.id;
    if (typeof name !== 'string' || !name) throw new Error(`gating set ${set}: scenario missing name`);
    if (seen.has(name)) throw new Error(`gating set ${set}: duplicate scenario name ${JSON.stringify(name)}`);
    seen.add(name);
    if (!isAllowedGatingSuppression(set, name, sc.expectFail ?? null, sc.expectStop ?? null)) {
      throw new Error(`gating set ${set}: scenario ${JSON.stringify(name)} has unauthorized suppression expectFail=${JSON.stringify(sc.expectFail ?? null)} expectStop=${JSON.stringify(sc.expectStop ?? null)}`);
    }
  }
  if (requireAll) {
    for (const req of Object.keys(REQUIRED_GATING_SCENARIOS[set])) {
      if (!seen.has(req)) throw new Error(`gating set ${set}: missing required gating scenario ${JSON.stringify(req)}`);
    }
  }
}

/** Preloads and freezes every required gating scenario's default export before index.mjs/area loader executes so exports cannot be mutated in place. */
export async function freezeGatingRequiredExports(repoRoot, set, importModule = (u) => import(u)) {
  if (!Object.hasOwn(REQUIRED_GATING_SCENARIOS, set)) return;
  for (const relPath of Object.values(REQUIRED_GATING_SCENARIOS[set])) {
    const absPath = path.resolve(repoRoot, relPath);
    if (!fs.existsSync(absPath)) continue;
    const mod = await importModule(pathToFileURL(absPath).href);
    const exp = mod?.default;
    if (exp && typeof exp === 'object') {
      if (Array.isArray(exp.expectFail)) Object.freeze(exp.expectFail);
      if (Array.isArray(exp.expectStop)) Object.freeze(exp.expectStop);
      Object.freeze(exp);
    }
  }
}

/** Verifies:
 *  1) Every required gating scenario in REQUIRED_GATING_SCENARIOS[set] is present AND strictly the exact pinned file's default export (===),
 *     preventing substitution of a different same-named file (marked or unmarked).
 *  2) Every gating scenario carrying a non-null expectFail/expectStop mark matches GATING_MARKED_FILES[set] with unmodified non-mark bodySha256. */
export async function verifyGatingScenarioFiles(
  repoRoot,
  set,
  rawScenarios,
  builtScenarios,
  { importModule = (u) => import(u), requireAll = true } = {},
) {
  if (!Object.hasOwn(REQUIRED_GATING_SCENARIOS, set)) return;
  const requiredTable = REQUIRED_GATING_SCENARIOS[set];
  const pinnedMarkedTable = GATING_MARKED_FILES[set];
  const byName = new Map();
  for (let i = 0; i < builtScenarios.length; i += 1) {
    byName.set(builtScenarios[i].name, { raw: rawScenarios[i], built: builtScenarios[i] });
  }
  const modCache = new Map();
  const loadPinned = async (relPath) => {
    const absPath = path.resolve(repoRoot, relPath);
    if (!modCache.has(absPath)) modCache.set(absPath, await importModule(pathToFileURL(absPath).href));
    return { absPath, mod: modCache.get(absPath) };
  };

  if (requireAll) {
    for (const [name, relPath] of Object.entries(requiredTable)) {
      const entry = byName.get(name);
      if (!entry) throw new Error(`gating set ${set}: missing required gating scenario ${JSON.stringify(name)}`);
      const { mod } = await loadPinned(relPath);
      if (!mod || entry.raw !== mod.default || mod.default?.name !== name) {
        throw new Error(`gating set ${set}: required scenario ${JSON.stringify(name)} does not match pinned module export ${relPath}`);
      }
    }
  } else {
    for (const [name, entry] of byName.entries()) {
      if (!Object.hasOwn(requiredTable, name)) continue;
      const relPath = requiredTable[name];
      const { mod } = await loadPinned(relPath);
      if (!mod || entry.raw !== mod.default || mod.default?.name !== name) {
        throw new Error(`gating set ${set}: required scenario ${JSON.stringify(name)} does not match pinned module export ${relPath}`);
      }
    }
  }

  for (let i = 0; i < builtScenarios.length; i += 1) {
    const sc = builtScenarios[i];
    if (sc.expectFail === null && sc.expectStop === null) continue;
    const pin = Object.hasOwn(pinnedMarkedTable, sc.name) ? pinnedMarkedTable[sc.name] : null;
    if (!pin) {
      throw new Error(`gating set ${set}: marked scenario ${JSON.stringify(sc.name)} is not pinned in GATING_MARKED_FILES`);
    }
    const { absPath, mod: pinnedMod } = await loadPinned(pin.file);
    if (!pinnedMod || rawScenarios[i] !== pinnedMod.default || pinnedMod.default?.name !== sc.name) {
      throw new Error(`gating set ${set}: marked scenario ${JSON.stringify(sc.name)} does not match pinned module export ${pin.file}`);
    }
    const bodyHash = crypto.createHash('sha256').update(stripGatingMarkLines(fs.readFileSync(absPath, 'utf8'))).digest('hex');
    if (bodyHash !== pin.bodySha256) {
      throw new Error(`gating set ${set}: marked scenario ${JSON.stringify(sc.name)} body modified while suppression mark active (${pin.file})`);
    }
  }
}

const freezeMark = (m) => (Array.isArray(m) ? Object.freeze([...m]) : m);

/** the marks of a set of scenarios: each mark is 'new' or an issue of the set's allowed list (a mark outside that list is refused) */
export function checkMarks(scenarios, allowed) {
  for (const sc of scenarios) {
    for (const m of marksOf(sc.expectFail)) {
      if (m === 'new') continue;
      if (!MARK.test(String(m)) || !Array.isArray(allowed) || !allowed.includes(m)) {
        throw new Error(`scenario ${sc.name ?? sc.id}: expectFail ${JSON.stringify(m)} is not one of the allowed marks (${(allowed ?? []).join(', ')}) or new`);
      }
    }
  }
}

/** the area of a scenario ID (`<領域>/<名前>`) or a feature ID (`<領域>/<種類>/<名前>`); null when the area is not one of the 13 */
export function areaOf(id) {
  const m = /^([a-z]+)\//.exec(String(id));
  return m && AREAS.includes(m[1]) ? m[1] : null;
}

/** the mark of a known stop (expectStop): null, `#<Issue の番号>` or 'new', named in the error as expectStop; it needs a known failure (expectFail) */
function stopMark(v, id, expectFail) {
  if (v === undefined || v === null) return null;
  let mark;
  try {
    mark = checkMark(v);
  } catch {
    throw new Error(`scenario ${id}: expectStop ${JSON.stringify(v)}: use '#<Issue の番号>' or 'new'`);
  }
  if (expectFail === null) throw new Error(`scenario ${id}: expectStop needs expectFail (a stop is allowed only in a known failure)`);
  return mark;
}

/** the least time (ms) a scenario needs left in its display row's budget to start: a non-negative number */
export function needsOf(ms, id = '?') {
  if (ms === undefined || ms === null) return 0;
  if (typeof ms !== 'number' || !(ms >= 0)) throw new Error(`scenario ${id}: needsMs is a number of ms from 0`);
  return ms;
}

/** the covers of a scenario (feature IDs `<領域>/<種類>/<名前>`): an array of distinct feature IDs of the 13 areas; a copy is returned */
function coversOf(covers, id) {
  const list = covers ?? [];
  if (!Array.isArray(list)) throw new Error(`scenario ${id}: covers is an array of feature IDs`);
  for (const c of list) {
    const f = FEATURE_ID.exec(String(c));
    if (!f || !AREAS.includes(f[1])) throw new Error(`scenario ${id}: cover ${JSON.stringify(c)} must be a feature ID (<領域>/<種類>/<名前>, the area one of the 13)`);
  }
  if (new Set(list).size !== list.length) throw new Error(`scenario ${id}: covers repeats a feature`);
  return [...list];
}

/**
 * defineScenario({ id, area?, covers, displays, expectFail, expectStop?, needsMs?, atStartup?, ownPage?, run(ctx) }).
 * id is `<領域>/<名前>` (area is its first part; `area`, when given, must agree). covers: the feature IDs the scenario checks (`<領域>/<種類>/<名前>`).
 * displays: the display names (default DEFAULT_DISPLAYS). expectFail: null, '#<Issue>' or 'new'. expectStop: null, '#<Issue>' or 'new': the engine's stop is a known
 * part of the failure (it needs expectFail; without it, a stop fails the scenario). needsMs: the least time left in the row's budget to start (default 0).
 * atStartup: run on a fresh page before the runner dismisses the startup windows. ownPage (default false): run in a page of its own (a new browser context, after the
 * shared page of the row is closed), because it changes a state that the shared page keeps (the display language): the shared scenarios after it start in a new page.
 * run(ctx) returns { ok, notes, results }.
 */
export function defineScenario(s) {
  if (!s || typeof s !== 'object') throw new Error('defineScenario needs an object');
  const m = SCENARIO_ID.exec(String(s.id ?? ''));
  if (!m) throw new Error(`scenario id ${JSON.stringify(s.id)}: use <領域>/<名前> (lower case, digits, hyphens)`);
  if (!AREAS.includes(m[1])) throw new Error(`scenario ${s.id}: area ${m[1]} is not one of ${AREAS.join(', ')}`);
  if (s.area !== undefined && s.area !== m[1]) throw new Error(`scenario ${s.id}: area ${s.area} does not match the id`);
  const covers = coversOf(s.covers, s.id);
  const displays = s.displays ?? DEFAULT_DISPLAYS;
  if (!Array.isArray(displays) || displays.length === 0) throw new Error(`scenario ${s.id}: displays is a non-empty array`);
  if (typeof s.run !== 'function') throw new Error(`scenario ${s.id}: run(ctx) is a function`);
  const expectFail = freezeMark(checkMark(s.expectFail));
  const expectStop = freezeMark(stopMark(s.expectStop, s.id, expectFail));
  return Object.freeze({ kind: 'scenario', id: s.id, name: s.id, area: m[1], covers: Object.freeze([...covers]), displays: Object.freeze([...displays]), expectFail, expectStop, needsMs: needsOf(s.needsMs, s.id), atStartup: s.atStartup === true, ownPage: s.ownPage === true, run: s.run });
}

/** a scenario of the older set form ({ name, expectFail, expectStop?, run, beforeLoad?, expect?, displays?, covers? }; scenarios/<set>/index.mjs, set = smoke, browser-face or regression):
 *  it names the features it checks in covers (none by default), and each runs in a page of its own. displays: the names it declares (default: the three of the older form) */
export function legacyScenario(s, set = 'smoke') {
  const displays = s.displays ?? ['4k-dpr1', '4k-dpr2', '4k-random'];
  if (!Array.isArray(displays) || displays.length === 0) throw new Error(`scenario ${s.name}: displays is a non-empty array`);
  const expectFail = freezeMark(checkMark(s.expectFail ?? null));
  const expectStop = freezeMark(stopMark(s.expectStop, s.name, expectFail));
  return Object.freeze({
    kind: 'legacy', id: s.name, name: s.name, area: set, covers: Object.freeze(coversOf(s.covers, s.name)), displays: Object.freeze([...displays]), expectFail,
    expectStop, needsMs: 0, expect: s.expect ?? null, beforeLoad: s.beforeLoad, run: s.run,
  });
}

/** the sort order of the shards and of the output: the IDs in ascending string order */
export function sortById(list) {
  return [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** the scenarios of one shard `i/n` (1-based): the sorted list's index % n === i - 1 (deterministic) */
export function shardOf(list, i, n) {
  return sortById(list).filter((_, k) => k % n === i - 1);
}

/**
 * the theme and the language a visual scenario starts in, read from its ID (visual/theme-<slug>-<kind>, visual/(text-)language-<code>…); '' for the others.
 * It orders the run only: each scenario sets its own state (lib/visual.mjs `ensure`). The ones that start in the same state run one after another, so that
 * the theme and the language are changed once per group (a change is about 30 s on the Settings window).
 */
export function startOf(id) {
  const t = /^visual\/theme-(.+)-(?:golden|edge|text|black)$/.exec(String(id));
  const l = /^visual\/(?:text-)?language-([a-z]{2})(?:-|$)/.exec(String(id));
  return { theme: t ? t[1] : '', language: l ? l[1] : '' };
}

/** the list in the order it runs: by the start state (the theme, then the language), stable; the scenarios of the other areas keep their order */
export function runOrder(list) {
  return list
    .map((sc, i) => ({ sc, i, s: startOf(sc.id) }))
    .sort((a, b) => a.s.theme.localeCompare(b.s.theme) || a.s.language.localeCompare(b.s.language) || a.i - b.i)
    .map((x) => x.sc);
}
