/* Offline support for the installed web app: the app shell is cached up front,
   CMaps and fonts as they're first needed. Bump VERSION when files change. */
const VERSION = 'pdftools-v3';
const SHELL = [
    './', 'index.html', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png',
    'css/app.css',
    'js/theme.js', 'js/platform.js', 'js/ui.js', 'js/tools.js', 'js/viewer.js', 'js/main.js',
    'vendor/pdf.min.js', 'vendor/pdf.worker.min.js', 'vendor/pdf_viewer.js', 'vendor/pdf_viewer.css',
    'vendor/pdf-lib.min.js', 'vendor/jszip.min.js',
];

self.addEventListener('install', (e) => {
    e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (e) => {
    const url = new URL(e.request.url);
    if (e.request.method !== 'GET' || url.origin !== location.origin) return;
    e.respondWith(
        caches.open(VERSION).then(async (cache) => {
            const hit = await cache.match(e.request, { ignoreSearch: true });
            if (hit) return hit;
            const res = await fetch(e.request);
            if (res.ok && url.pathname.includes('/vendor/')) cache.put(e.request, res.clone());
            return res;
        })
    );
});
