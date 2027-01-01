// Only the 'spendline' cache is ever touched: hevil26.github.io is shared with other apps.
const CACHE = 'spendline';
addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.add(new Request('./', { cache: 'reload' })))));
addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(res => {
    if (res.ok) { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put('./', copy))); }
    return res;
  }, async () => (await caches.match('./', { cacheName: CACHE })) ?? Response.error()));
});
