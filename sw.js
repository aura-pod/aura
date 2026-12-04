const CACHE_NAME = 'ora-pwa-v4';
const urlsToCache = [
  '/',
  '/index.html',
  '/aura-192.png'
];

self.addEventListener('install', event => {
  self.skipWaiting(); // تفعيل التحديث فوراً
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(urlsToCache))
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  // 1. تجاهل الطلبات غير الـ GET أو التي تحتوي على بيانات تيليغرام
  if (event.request.method !== 'GET' || event.request.url.includes('tgWebApp')) {
    return;
  }

  // 2. استراتيجية Network First (الأولوية للإنترنت ثم الكاش) لتجنب أخطاء الرجوع في تيليغرام
  event.respondWith(
    fetch(event.request)
      .then(response => {
        // تحديث الكاش بالنسخة الأحدث إذا كان الاتصال ممتازاً
        const responseClone = response.clone();
        caches.open(CACHE_NAME).then(cache => {
          cache.put(event.request, responseClone);
        });
        return response;
      })
      .catch(() => {
        // إذا انقطع الإنترنت، اسحب من الكاش
        return caches.match(event.request);
      })
  );
});

// استقبال الإشعار وعرضه على شاشة الموبايل
self.addEventListener('push', (event) => {
  let data = {
    title: 'أورا للطباعة حسب الطلب',
    body: 'نزل تصميم جديد بناسب اهتمامك!',
    url: '/index.html',
    tag: 'aura-' + Date.now()
  };

  if (event.data) {
    try {
      data = { ...data, ...event.data.json() };
    } catch (e) {
      data.body = event.data.text();
    }
  }

  const options = {
    body: data.body,
    icon: '/aura-192.png',
    badge: '/aura-badge-128.png',
    tag: data.tag, // tag فريد لكل تصميم حتى تظهر الإشعارات تحت بعضها ولا يمسح الجديد القديم
    renotify: true,
    data: { url: data.url || '/index.html' }
  };

  event.waitUntil(
    self.registration.showNotification(data.title, options)
  );
});

// فتح رابط التصميم أو الصفحة ضمن سياق PWA عند ضغط الزبون على الإشعار
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || '/index.html', self.location.origin).href;

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          return client.focus().then((focusedClient) => {
            if ('navigate' in focusedClient && focusedClient.url !== targetUrl) {
              return focusedClient.navigate(targetUrl);
            }
          });
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
