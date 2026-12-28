/* Voo Divertido — service worker v10: cache-first seguro do app shell.
   Painel admin e API nunca entram no cache (dado do painel é só da sessão).
   Ao publicar versão nova: subir o número do CACHE aqui E no btnBaixarTudo
   do index.html (mesmo nome), senão quem já baixou fica na versão antiga. */
const CACHE = "voo-divertido-v10";
const ARQUIVOS = ["./","./index.html","./manifest.webmanifest","./icon.svg","./icon-192.svg","./icon-512.svg"];
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then(async (cache) => {
    // App shell é obrigatório: sem ./ e ./index.html a instalação FALHA e o
    // cache anterior (que funciona offline) continua valendo.
    await Promise.all(["./", "./index.html"].map((a) => cache.add(a)));
    // Ícone/manifest podem falhar sem derrubar a instalação.
    await Promise.allSettled(ARQUIVOS.slice(2).map((a) => cache.add(a)));
  }).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys()
    .then((nomes) => Promise.all(nomes.filter((n) => n !== CACHE).map((n) => caches.delete(n))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith("/voo-divertido/admin.html") || url.pathname.startsWith("/api/")) return;
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((emCache) => {
      if (emCache) return emCache;
      return fetch(event.request).then((resposta) => {
        if (resposta.ok && resposta.type === "basic") {
          const copia = resposta.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copia));
        }
        return resposta;
      }).catch(() => event.request.mode === "navigate"
        ? caches.match("./index.html")
        : new Response("", { status: 503 }));
    })
  );
});
