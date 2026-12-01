// Remove the previous offline cache. The private app must be served through the login gate.
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('lifeledger-')).map((key) => caches.delete(key)));
    await self.registration.unregister();
    await self.clients.claim();
  })());
});

