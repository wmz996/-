const CACHE = 'shoulong-v4';
const SHELL = [
  './', './index.html', './app.css', './src/app.js', './src/db.js',
  './src/compose.js', './src/ocr.js', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 系统分享（POST）落盘：长文本不受地址栏长度限制
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('shoulong', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      if (!d.objectStoreNames.contains('share')) d.createObjectStore('share', { keyPath: 'id', autoIncrement: true });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function receiveShare(req) {
  try {
    const form = await req.formData();
    const text = [form.get('text'), form.get('title'), form.get('url')]
      .filter(Boolean).join('\n').trim();
    if (text) {
      const d = await openDB();
      await new Promise((res, rej) => {
        const t = d.transaction('share', 'readwrite');
        t.objectStore('share').add({ text, at: Date.now() });
        t.oncomplete = () => { d.close(); res(); };
        t.onerror = () => rej(t.error);
      });
    }
  } catch (_) { /* 存不下也要跳回去，内容还在剪贴板或源 App 里 */ }
  return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
}

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);

  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith(receiveShare(req));
    return;
  }
  if (req.method !== 'GET') return;
  if (url.origin !== location.origin) return; // 外部（OCR 模型）走网络

  // 页面导航：先网络，断网再用缓存，避免更新后还开旧壳
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then(res => {
        if (res && res.ok) caches.open(CACHE).then(c => c.put(req, res.clone()));
        return res;
      }).catch(async () => (await caches.match(req)) || (await caches.match('./index.html')) || Response.error())
    );
    return;
  }

  e.respondWith(
    caches.match(req).then(hit => {
      const net = fetch(req).then(res => {
        if (res && res.ok) caches.open(CACHE).then(c => c.put(req, res.clone()));
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
