// Agro-Pingas: funciona sem rede. A app vem primeiro da rede (para ter sempre a última versão);
// sem rede usa a cópia guardada. Bibliotecas (Supabase, letra, JSZip) ficam em cache.
const C='agro-v14';
const SHELL=['./','./index.html','./config.js?v=3','./manifest.webmanifest','./icon-180.png','./icon-192.png','./icon-512.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  const r=e.request;if(r.method!=='GET')return;const u=new URL(r.url);
  if(/supabase\.co$/.test(u.hostname))return; // dados: sempre direto ao Supabase
  if(u.origin===location.origin){
    e.respondWith(fetch(r).then(res=>{const cp=res.clone();caches.open(C).then(c=>c.put(r,cp));return res}).catch(()=>caches.match(r,{ignoreSearch:true}).then(m=>m||caches.match('./index.html'))));
  }else if(/cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|fonts\.(googleapis|gstatic)\.com/.test(u.hostname)){
    e.respondWith(caches.match(r).then(m=>m||fetch(r).then(res=>{const cp=res.clone();caches.open(C).then(c=>c.put(r,cp));return res})));
  }
});
// notificações: chegam mesmo com a app fechada
self.addEventListener('push',e=>{let d={};try{d=e.data.json()}catch(_){d={title:'Agro-Pingas',body:e.data?e.data.text():''}}
  e.waitUntil(self.registration.showNotification(d.title||'Agro-Pingas',{body:d.body||'',tag:d.tag||'agro',icon:'icon-192.png',badge:'icon-192.png',data:{url:d.url||'./'}}))});
self.addEventListener('notificationclick',e=>{e.notification.close();e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(ws=>{for(const w of ws){if('focus' in w)return w.focus()}return clients.openWindow((e.notification.data&&e.notification.data.url)||'./')}))});
