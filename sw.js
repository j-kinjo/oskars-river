// Oskar's River — service worker (main app + school app)
// Makes both apps open with no signal. Network-first for our own files so
// updates still arrive the moment there is signal; cached copy otherwise.
// Supabase / CGM requests are never cached — the apps keep their own data.
var CACHE = 'river-__BUILD_ID__';
var CORE = ['./', './index.html', './backfill.js', './manifest.webmanifest',
  './school/', './school/index.html', './school/manifest.webmanifest',
  './icons/main-180.png', './icons/main-192.png', './icons/main-512.png',
  './icons/school-180.png', './icons/school-192.png', './icons/school-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return Promise.all(CORE.map(function (u) { return c.add(new Request(u, { cache: 'reload' })).catch(function () {}); }));
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k.indexOf('river-') === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

function timeout(ms, p) {
  return new Promise(function (res, rej) { var t = setTimeout(function () { rej(new Error('timeout')); }, ms); p.then(function (v) { clearTimeout(t); res(v); }, function (e) { clearTimeout(t); rej(e); }); });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);

  if (url.origin === self.location.origin) {
    e.respondWith(
      timeout(4000, fetch(req)).then(function (res) {
        if (res && res.ok) { var copy = res.clone(); caches.open(CACHE).then(function (c) { c.put(req, copy); }); }
        return res;
      }).catch(function () {
        return caches.match(req, { ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          if (req.mode === 'navigate') {
            var school = url.pathname.indexOf('/school') >= 0;
            return caches.match(school ? './school/index.html' : './index.html');
          }
          return Response.error();
        });
      })
    );
    return;
  }

  if (/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) {
    e.respondWith(caches.match(req).then(function (hit) {
      var net = fetch(req).then(function (res) { var copy = res.clone(); caches.open(CACHE).then(function (c) { c.put(req, copy); }); return res; });
      return hit || net;
    }));
  }
});
