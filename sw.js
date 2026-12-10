/* Service worker: guarda la app en el teléfono para que funcione sin internet.
 * Al publicar cambios, sube el número de CACHE para que los teléfonos se actualicen. */
const CACHE = 'casting-inacapito-v10';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './vendor/qrcode.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);
  // Solo archivos propios; la sincronización (script.google.com) va directo a la red.
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  // Páginas: siempre responde con index.html guardado (la app usa rutas con #)
  const key = req.mode === 'navigate' ? './index.html' : req;

  // "Stale-while-revalidate": responde al tiro desde el teléfono y actualiza en segundo plano
  event.respondWith(
    caches.open(CACHE).then(async cache => {
      const cached = await cache.match(key, { ignoreSearch: true });
      const network = fetch(req).then(res => {
        if (res && res.ok) cache.put(key, res.clone());
        return res;
      }).catch(() => null);
      if (cached) { event.waitUntil(network); return cached; }
      return (await network) || new Response('Sin conexión', { status: 503, statusText: 'Offline' });
    })
  );
});
