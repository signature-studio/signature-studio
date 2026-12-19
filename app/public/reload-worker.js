// Keep the old document alive until FL has saved its settings on exit. No responses are cached.
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.mode !== 'navigate' || request.destination !== 'document' || request.method !== 'GET') return;
  // The current Chromium FetchEvent exposes the old window as clientId; the
  // Fetch API's dedicated field for a replaced document is replacesClientId.
  const oldClientId = event.replacesClientId || event.clientId;
  if (!oldClientId) return;
  if (request.cache !== 'no-cache' && request.cache !== 'reload') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || (url.pathname !== '/' && url.pathname !== '/index.html')) return;

  event.respondWith(
    (async () => {
      // Do not ask FL to close if the replacement document cannot be served.
      const response = await fetch(request);
      if (!response.ok || !response.headers.get('Content-Type')?.startsWith('text/html') || request.signal.aborted)
        return response;
      const client = await self.clients.get(oldClientId);
      if (client?.type !== 'window' || client.frameType !== 'top-level') return response;
      const current = new URL(client.url);
      current.hash = '';
      if (current.href !== url.href || request.signal.aborted) return response;

      await new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        // Longer than the engine's bounded exit request, but do not hold a reload indefinitely.
        const timeout = setTimeout(done, 8000);
        function done() {
          clearTimeout(timeout);
          request.signal.removeEventListener('abort', abort);
          port1.close();
          resolve();
        }
        function abort() {
          port1.postMessage('abort-reload');
          done();
        }
        port1.onmessage = ({ data }) => {
          if (data?.type === 'reload-exit')
            console.info(`graceful reload: engine exit acknowledged (${data.reason}, code ${data.code})`);
          done();
        };
        request.signal.addEventListener('abort', abort, { once: true });
        try {
          client.postMessage('prepare-reload', [port2]);
        } catch {
          port2.close();
          done();
        }
      });
      return response;
    })(),
  );
});
