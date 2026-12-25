// App Platón: guarda la "cáscara" de la app (cabecera, pestañas, logos) para que abra al tiro.
// Los módulos (páginas de ChatGPT, etc.) se cargan siempre desde internet.
const CACHE = "platon-app-v55";
const ARCHIVOS = ["./", "manifest.json", "logo-simbolo.png", "logo-anasep.png", "logo-na.svg", "icono-192.png"];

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
    const raiz = new URL("./", self.registration.scope).href;
    const url = new URL(r.url); url.searchParams.delete("t");
    const esRaiz = r.mode === "navigate" && url.href.split("?")[0] === raiz;
    const clave = esRaiz ? raiz : url.href;
    try {
      // "no-cache": pregunta siempre al servidor si hay versión nueva (si no cambió, responde rápido sin bajar todo)
      const res = await fetch(r.mode === "navigate" ? new Request(r.url, { cache: "no-cache", credentials: "same-origin" })
                                                  : new Request(r, { cache: "no-cache" }));
      if (res.ok) c.put(clave, res.clone());
      return res;
    } catch (_) {
      return (await c.match(clave)) || Response.error();
    }
  })());
});

// Avisos (por ejemplo, "Actualizar banco" de las 7:00). Al tocarlos se abre Platón en el módulo indicado.
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { cuerpo: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.titulo || "Platón", {
    body: d.cuerpo || "", icon: "icono-192.png", badge: "icono-192.png", tag: d.tag || "banco", renotify: true,
    data: { url: d.url || "./#flujo" } }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const destino = new URL((e.notification.data && e.notification.data.url) || "./#flujo", self.registration.scope);
  destino.searchParams.set("aviso", Date.now());
  e.waitUntil((async () => {
    const raiz = new URL(self.registration.scope).pathname;
    const abiertas = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const app = abiertas.find(c => new URL(c.url).pathname === raiz);
    if (app) {
      await app.focus();
      try { return await app.navigate(destino.href); } catch (_) { /* sigue abajo */ }
    }
    return self.clients.openWindow(destino.href);
  })());
});
