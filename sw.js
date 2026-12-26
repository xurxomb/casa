/* MiHOME · abre aunque no haya red (con los últimos datos guardados en el propio panel) */
const V = 'casa-4.0';
const SHELL = ['./', 'app.js', 'fondo.js', 'cristal.js', 'styles.css', 'icon.svg', 'mifut.svg', 'manifest.webmanifest'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('casa-') && k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.hostname === 'ntfy.sh') return;   // las órdenes nunca se guardan
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok && (u.origin === location.origin || /fonts\.(googleapis|gstatic)\.com$/.test(u.hostname))) { const c = r.clone(); caches.open(V).then((x) => x.put(e.request, c)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((h) => h || (e.request.mode === 'navigate' ? caches.match('./') : Response.error()))));
});
