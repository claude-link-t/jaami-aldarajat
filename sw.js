// Keeps the app opening and reading without a connection. Raise V whenever any file changes.
const V='jaami-12';
const FILES=['./','index.html','app.js','worker.js','reader.js','digits.bin','manifest.webmanifest','icons/192.png','icons/512.png','icons/apple.png',...['400','500','700'].flatMap(w=>['arabic','latin'].map(s=>`fonts/rp-${s}-${w}.woff2`)),'fonts/pp-arabic-600.woff2','fonts/pp-latin-600.woff2'];
self.addEventListener('install',e=>e.waitUntil(caches.open(V).then(c=>c.addAll(FILES.map(f=>new Request(f,{cache:'reload'})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==V).map(x=>caches.delete(x)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);if(e.request.method!=='GET'||u.origin!==location.origin)return;
  e.respondWith(caches.match(e.request,{ignoreSearch:true}).then(r=>r||fetch(e.request)));
});
