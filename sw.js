/* Mon Sport : fonctionnement hors connexion */
const VERSION = 'sport-v0.21.2';
const FILES = ['./', 'index.html', 'cloud.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];
const BASE = new URL('./', self.location.href);
const dansSport = (url) => url.origin === BASE.origin && url.pathname.startsWith(BASE.pathname);
const SDK = 'https://www.gstatic.com/firebasejs/';

const ILLUS = 'illus/';
// 0.21.1 : les animations des exercices sont mises de côté à l'installation, sans bloquer si l'une manque,
// pour être là à la salle même sans réseau.
// Certaines plateformes répondent par la page HTML (statut 200) pour un fichier absent.
function estImage(r) {
  return r && r.ok && !r.redirected && /^image\/webp\b/i.test(r.headers.get('content-type') || '');
}
async function illusEnCache(c) {
  const ctrl = new AbortController();
  const limite = setTimeout(() => ctrl.abort(), 15000);
  const options = { cache: 'no-cache', signal: ctrl.signal };
  try {
    const r = await fetch(new URL(ILLUS + 'manifeste.json', BASE), options);
    if (!r.ok || r.redirected) return;
    const fichiers = Object.values(await r.json()).flatMap(f => Object.values(f));
    await Promise.allSettled(fichiers.filter(n => /^[a-z0-9]+_(bas|haut|muscles)\.webp$/.test(n))
      .map(async n => {
        const url = new URL(ILLUS + n, BASE).href;
        const image = await fetch(url, options);
        if (estImage(image)) await c.put(url, image);
      }));
  } catch { /* Les illustrations sont facultatives au démarrage. */ }
  finally { clearTimeout(limite); }
}

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES).then(() => illusEnCache(c))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('sport-') && k !== VERSION && k !== 'sport-sdk') /* uniquement les caches de Mon Sport : Budget et Le Saint Lait partagent la même adresse */.map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function timeout(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)); }

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Bibliothèque Firebase : gardée en cache pour démarrer même sans réseau.
  if (req.url.startsWith(SDK)) {
    e.respondWith(caches.open('sport-sdk').then((c) => c.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res && res.ok) c.put(req, res.clone());
      return res;
    }))));
    return;
  }
  // Illustrations : la copie en cache d'abord (elles ne changent qu'avec une nouvelle version), sinon le réseau.
  if (dansSport(url) && url.pathname.startsWith(new URL(ILLUS, BASE).pathname) && /\.webp$/.test(url.pathname)) {
    const reponse = caches.open(VERSION).then(async c => {
      const hit = await c.match(req, { ignoreSearch: true });
      if (estImage(hit)) return { image: hit };
      const image = await fetch(req, { cache: 'no-cache' });
      const ecriture = estImage(image)
        ? c.put(new URL(url.pathname, BASE).href, image.clone()).catch(() => {}) : null;
      return { image, ecriture };
    });
    e.respondWith(reponse.then(x => x.image));
    e.waitUntil(reponse.then(x => x.ecriture).catch(() => {}));
    return;
  }
  if (!dansSport(url) || !FILES.some(f => new URL(f, BASE).pathname === url.pathname)) return;

  // Fichiers de l'appli : d'abord le réseau (pour avoir la dernière version), le cache si pas de réseau.
  e.respondWith(
    caches.open(VERSION).then((cache) =>
      Promise.race([fetch(req, { cache: 'no-cache' }), timeout(4000)])
        .then((res) => {
          if (!res.ok) return cache.match(req, { ignoreSearch: true }).then(hit => hit || res);
          if (!res.redirected) cache.put(new URL(url.pathname, BASE).href, res.clone()).catch(() => {});
          return res;
        })
        .catch(() => cache.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)))
    )
  );
});

// Toucher la notification de fin de repos ramène dans l'appli.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    for (const c of cs) { if (dansSport(new URL(c.url)) && 'focus' in c) return c.focus(); }
    return self.clients.openWindow('./');
  }));
});
