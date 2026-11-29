/* Eat Out service worker: keeps food photos, logos and map tiles on the phone after the first view.
   Only images are handled; the app itself and its data always come fresh from the network. */
const C="eo-img-v1",MAX=800;
self.addEventListener("install",()=>self.skipWaiting());
self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));
const trim=async()=>{const c=await caches.open(C),k=await c.keys();for(let i=0;i<k.length-MAX;i++)await c.delete(k[i])};
self.addEventListener("fetch",e=>{const r=e.request;if(r.method!=="GET"||r.destination!=="image")return;
 const u=new URL(r.url);if(u.origin===location.origin&&!/^\/api\/(tile|logo|img)/.test(u.pathname))return;
 e.respondWith(caches.open(C).then(async c=>{const hit=await c.match(r);if(hit)return hit;
  const res=await fetch(r);if(res.ok||res.type==="opaque"){c.put(r,res.clone()).then(trim).catch(()=>{})}return res}))});
/* The page tells us when a saved picture turned out to be broken, so it is fetched again next time. */
self.addEventListener("message",e=>{const d=e.data||{};if(d.del)e.waitUntil(caches.open(C).then(c=>c.delete(d.del)))});
