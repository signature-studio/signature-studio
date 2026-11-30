// Persistent browser-level CDP session cache for Browser.setPermission('persistent-storage', 'granted').
// Chromium CDP BrowserHandler::Disable() calls ResetPermissions() whenever a browser CDP session
// is detached, wiping every permission that session granted before navigation even starts.
// Keeping one persistent session per Browser (until browser.close()) preserves persistent-storage cleanly.
const browserCdpSessions = new WeakMap();

async function resolveBrowserCdp(browserOrCdp) {
  if (typeof browserOrCdp?.send === 'function') return browserOrCdp;
  let sessionP = browserCdpSessions.get(browserOrCdp);
  if (!sessionP) {
    sessionP = Promise.resolve().then(() => browserOrCdp.newBrowserCDPSession());
    browserCdpSessions.set(browserOrCdp, sessionP);
    if (typeof browserOrCdp.once === 'function') {
      browserOrCdp.once('disconnected', () => {
        if (browserCdpSessions.get(browserOrCdp) === sessionP) browserCdpSessions.delete(browserOrCdp);
      });
    }
    sessionP.catch(() => {
      if (browserCdpSessions.get(browserOrCdp) === sessionP) browserCdpSessions.delete(browserOrCdp);
    });
  }
  return sessionP;
}

/** Grants standard Chromium persistent-storage permission to an isolated browser context without detaching the CDP session. */
export async function grantPersistentStorage(browserOrCdp, browserContextId, origin) {
  const browserCdp = await resolveBrowserCdp(browserOrCdp);
  await browserCdp.send('Browser.setPermission', {
    permission: { name: 'persistent-storage' },
    setting: 'granted',
    origin,
    browserContextId,
  });
}
