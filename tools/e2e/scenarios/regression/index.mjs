// The regression set (Issue #1408 + Project Crucible Perceptual QA & Exploratory Crash Crawl):
// r01..r18: owner regression reports; r19..r21: active drag responsiveness/inertia/edge-glitches,
// Mute/Solo LED wall-clock fade cadence, and Welcome/UI exploratory crash crawler; r22: the riff machine's notes added to the Piano roll (Issue #1674);
// r23: an effect inserted into a Mixer FX slot (Issue #1847); r24: the DwmFlush pace stays the rate the guest was given after a display rate change (Issue #1848);
// r25: the Control Creator's Animate preview changes frame after frame, without a long stall (Issue #1881);
// r26: the Plugin Picker overlay closes on Escape (F8, after WebView2 occlusion, and from the Mixer FX slot), and a double click with 2 CSS px of travel at DPR 2 inserts a plugin (Issue #1849).
// A scenario's mark (expectFail) may only name an issue of ALLOWED_MARKS; run.mjs refuses any other mark.
import r01 from './r01-hidpi-edge-and-text.mjs';
import r02 from './r02-browser-sounds-stacking.mjs';
import r03 from './r03-open-demo-project.mjs';
import r04 from './r04-clipboard-copy.mjs';
import r05 from './r05-clipboard-paste.mjs';
import r06 from './r06-clipboard-permission-knob.mjs';
import r07 from './r07-topbar-numbers.mjs';
import r08 from './r08-cursor-window-edge.mjs';
import r09 from './r09-cursor-pencil-mode.mjs';
import r10 from './r10-theme-switch-all-13.mjs';
import r11 from './r11-language-switch-all-7.mjs';
import r12 from './r12-recent-persists.mjs';
import r13 from './r13-settings-general-scroll.mjs';
import r14 from './r14-chord-progression-start.mjs';
import r15 from './r15-riff-machine-open.mjs';
import r16 from './r16-topbar-menu-value.mjs';
import r17 from './r17-mouse-1000hz-no-dropout.mjs';
import r18 from './r18-startup-no-dropout-10s.mjs';
import r19 from './r19-drag-responsiveness.mjs';
import r20 from './r20-led-fade-cadence.mjs';
import r21 from './r21-welcome-ui-crash-crawl.mjs';
import r22 from './r22-riff-notes-added.mjs';
import r23 from './r23-mixer-fx-insert.mjs';
import r24 from './r24-dwm-anim-pacing.mjs';
import r25 from './r25-control-creator-animate-cadence.mjs';
import r26 from './r26-plugin-picker-overlay.mjs';

export { OPEN_ISSUES as ALLOWED_MARKS } from './common.mjs';

export default [
  r01, r02, r03, r04, r05, r06, r07, r08, r09, r10, r11, r12, r13, r14, r15, r16, r17, r18,
  r19, r20, r21, r22, r23, r24, r25, r26,
];
