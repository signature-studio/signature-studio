// Grants Chromium persistent-storage permission over a live persistent CDP session without detaching it.
// Chromium CDP BrowserHandler::Disable() calls ResetPermissions() whenever a CDP session that granted
// permissions is detached, wiping every permission before navigation even starts. Keeping the persistent
// context's CDP session attached for the life of the context preserves persistent-storage across goto/reload.

/** Grants standard Chromium persistent-storage permission on a live CDP session without detaching it. */
export async function grantPersistentStorage(cdp, browserContextId, origin) {
  if (typeof cdp?.send !== 'function') {
    throw new Error('grantPersistentStorage requires a live CDP session with send()');
  }
  await cdp.send('Browser.setPermission', {
    permission: { name: 'persistent-storage' },
    setting: 'granted',
    origin,
    browserContextId,
  });
}
