/* Den Collective: offline-ready app (PWA). Bump VERSION every time you upload a new index.html so installed apps update. */
const VERSION = 'den-v697';
const SHELL = ['/manifest.json', '/favicon-32x32.png?v=7', '/favicon-48x48.png?v=7', '/favicon.ico?v=7', '/apple-touch-icon.png?v=7', '/icon-192.png?v=7', '/icon-512.png?v=7', '/icon-maskable-512.png?v=7', '/assets/den-art.js?v=202', '/assets/den-wav.js?v=202'];
const EXTRA = [
  'https://fonts.googleapis.com/css2?family=Great+Vibes&display=swap',   // third-party files cached on install so they also work offline (fonts are added the first time the app is opened online)
  'https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,500;1,400;1,500&family=Caveat:wght@500;600&family=Special+Elite&display=swap',
  'https://cdnjs.cloudflare.com/ajax/libs/peerjs/1.5.4/peerjs.min.js' ];   // the booth's share link needs it, so it is ready before the first QR
const FOREIGN = /^(fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net)$/;
const isHtml = (res) => /text\/html/i.test(res.headers.get('content-type') || '');
// Safari refuses a redirected response for a page navigation, so store and serve a clean copy
const clean = (res) => res.redirected ? new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers }) : res;
const good = (res) => res.ok && !isHtml(res);   // a missing file answered with the app page is a failure, never a cached asset
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then(async (c) => {
    const page = await fetch(new Request('/', { cache: 'reload' }));
    if (!page.ok) throw new Error('page');          // only the app page is essential
    await c.put('/index.html', clean(page));
    await fetch(new Request('/studio/remote', { cache: 'reload' })).then((r) => (r.ok ? c.put('/studio/index.html', clean(r)) : null)).catch(() => {});
    await Promise.all(SHELL.map((u) => fetch(new Request(u, { cache: 'reload' })).then((r) => (good(r) ? c.put(u, r) : null)).catch(() => {})));
    Promise.all(EXTRA.map((u) => fetch(new Request(u, { mode: 'no-cors' })).then((r) => c.put(u, r)).catch(() => {})));   // not awaited: a slow outside server cannot stall the install
  }).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const r = e.request, u = new URL(r.url);
  if (u.origin === location.origin && u.pathname.startsWith('/api/')) return;   // cloud sign-in + sync always go straight to the network (never cached, never intercepted)
  if (r.method !== 'GET') return;
  if (/\.(mp3|m4a|ogg|wav)$/i.test(u.pathname)) return;   // songs are streamed straight from the network (media Range requests), never intercepted
  if (u.pathname.endsWith('.apk')) return;   // the Android installer is always downloaded straight from the network, never stored in the app cache
  // Studio and the remote: its small loader page is kept separately, so it opens with no internet and never overwrites the main app page
  if (r.mode === 'navigate' && u.origin === location.origin && /^\/studio(\/|$)/.test(u.pathname)) {
    e.respondWith(fetch(r.url, { cache: 'no-cache', credentials: 'same-origin' }).then((raw) => { const res = clean(raw); if (res.ok && isHtml(res)) { const cp = res.clone(); caches.open(VERSION).then((c) => c.put('/studio/index.html', cp)); } return res; }).catch(() => caches.match('/studio/index.html')));
    return;
  }
  if (u.origin === location.origin && u.pathname === '/' && r.mode !== 'navigate') {   // the Studio loader asks for the app itself
    e.respondWith(fetch(r, { cache: 'no-cache' }).catch(() => caches.match('/index.html')));
    return;
  }
  const APP_ROUTE = /^\/(long-distance|templates|spotlight|settings|setup|capture|editing|final|other-half|duo-booth|group-booth)(\/[A-Za-z0-9]{4,8})?\/?$/i.test(u.pathname);   // the app's own pages: open the app (its saved copy works offline too)
  if (r.mode === 'navigate' && u.origin === location.origin && u.pathname !== '/' && u.pathname !== '/index.html' && !APP_ROUTE) return;   // /privacy and /terms are real pages: open them from the network, never the app shell
  if (r.mode === 'navigate') {                                   // opening the app: NETWORK FIRST, so a reload always shows the newest version; the saved copy is only the offline fallback (or if the network takes over 2.5 s)
    const net = fetch(r.url, { cache: 'no-cache', credentials: 'same-origin' }).then((raw) => { const res = clean(raw); if (res.ok && isHtml(res)) { const cp = res.clone(); caches.open(VERSION).then((c) => c.put('/index.html', cp)); } return res; });
    const slow = new Promise((ok) => setTimeout(ok, 2500, null));
    e.respondWith(Promise.race([net.then((res) => (res.status >= 500 ? null : res)).catch(() => null), slow]).then((res) => res || caches.match('/index.html').then((hit) => hit || net)));
    e.waitUntil(net.catch(() => null));
    return;
  }
  if (u.origin === location.origin && u.search.indexOf('v=') >= 0) {   // versioned files (?v=...): saved copy first = instant on slow phones, refreshed quietly in the background; a new ?v= is a new file, so it is never stale
    e.respondWith(caches.match(r).then((hit) => {
      const net = fetch(r).then((res) => { if (good(res) && res.type === 'basic') { const cp = res.clone(); caches.open(VERSION).then((c) => c.put(r, cp)); } return res; });
      if (hit) { e.waitUntil(net.catch(() => null)); return hit; }
      return net;
    }));
    return;
  }
  if (u.origin === location.origin) {                              // the app's own other files: network first (never stuck behind an old copy), saved copy only when offline
    e.respondWith(fetch(r, { cache: 'no-cache' }).then((res) => { if (good(res)) { const cp = res.clone(); caches.open(VERSION).then((c) => c.put(r, cp)); } return res; }).catch(() => caches.match(r).then((hit) => hit || Response.error())));
    return;
  }
  if (FOREIGN.test(u.hostname)) {   // third-party fonts / libraries: saved copy first, refreshed quietly in the background
    e.respondWith(caches.match(r).then((hit) => {
      const net = fetch(r).then((res) => { if (res.ok || res.type === 'opaque') { const cp = res.clone(); caches.open(VERSION).then((c) => c.put(r, cp)); } return res; }).catch(() => hit);
      return hit || net;
    }));
  }
});

/* Event reminders: tapping a notification brings the app to the front (or opens it). Local only: no push server, no network, nothing from /api. */
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    for (const c of cs) { if (c.url && new URL(c.url).origin === location.origin && 'focus' in c) return c.focus(); }
    return self.clients.openWindow('/');
  }));
});
