// the gating smoke set (Harness V2): zero expectFail allowed (ALLOWED_MARKS = []).
import start from './start-welcome-default.mjs';
import welcomeStability from './welcome-close-stability.mjs';
import opfsFileOpen from './opfs-file-open.mjs';
import knob from './knob-right-click-permissions.mjs';
import knobLeftDrag from './knob-left-drag.mjs';
import playlistDrag from './playlist-drag.mjs';
import fileOpen from './file-open-demo.mjs';
import cursorSize from './cursor-size.mjs';
import pluginManager from './plugin-manager-opens.mjs';
import controlCreator from './control-creator-opens.mjs';
import pluginDatabase from './plugin-database-lists-builtins.mjs';
import pluginDatabaseRows from './plugin-database-rows-drawn.mjs';
import pageChrome from './page-chrome.mjs';
import contextMenuNone from './context-menu-none.mjs';
import clipboardLoad from './clipboard-load-permission.mjs';
import clipboardNoToast from './clipboard-no-toast.mjs';
import firstPaint from './first-paint-complete.mjs';

// Gating smoke suite allows ZERO suppressions
export const ALLOWED_MARKS = [];

export default [
  start,
  welcomeStability,
  opfsFileOpen,
  knob,
  knobLeftDrag,
  playlistDrag,
  fileOpen,
  cursorSize,
  pluginManager,
  controlCreator,
  pluginDatabase,
  pluginDatabaseRows,
  pageChrome,
  contextMenuNone,
  clipboardLoad,
  clipboardNoToast,
  firstPaint,
];
