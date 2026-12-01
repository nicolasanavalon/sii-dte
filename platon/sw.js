// App Platón: guarda la "cáscara" de la app (cabecera, pestañas, logos) para que abra al tiro.
// Los módulos (páginas de ChatGPT, etc.) se cargan siempre desde internet.
const CACHE = "platon-app-v10";
const ARCHIVOS = ["./", "manifest.json", "logo-simbolo.png", "logo-anasep.png", "icono-192.png"];

self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ARCHIVOS)).catch(() => {}));
});
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

// Primero internet (para tener siempre la última versión); si no hay conexión, la copia guardada.
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || new URL(r.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const clave = r.mode === "navigate" ? new URL("./", self.registration.scope).href : r;
    try {
      const res = await fetch(r);
      if (res.ok) c.put(clave, res.clone());
      return res;
    } catch (_) {
      return (await c.match(clave)) || Response.error();
    }
  })());
});
