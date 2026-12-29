/* Voo Divertido — service worker v12: cache-first seguro do app shell.
   Painel admin e API nunca entram no cache (dado do painel é só da sessão).
   Ao publicar versão nova: subir o número do CACHE aqui E no btnBaixarTudo
   do index.html (mesmo nome), senão quem já baixou fica na versão antiga. */
const CACHE = "voo-divertido-v12";
const ARQUIVOS = ["./","./index.html","./manifest.webmanifest","./icon.svg","./icon-192.svg","./icon-512.svg","./icon-maskable-512.svg"];
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then(async (cache) => {
    // App shell é obrigatório: sem ./ e ./index.html a instalação FALHA e o
    // cache anterior (que funciona offline) continua valendo.
    await Promise.all(["./", "./index.html"].map((a) => cache.add(a)));
    // Ícone/manifest podem falhar sem derrubar a instalação.
    await Promise.allSettled(ARQUIVOS.slice(2).map((a) => cache.add(a)));
  }));
});
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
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
  if (/\/voo-divertido\/admin(\.html)?$/.test(url.pathname) || url.pathname.startsWith("/api/")) return;
  const doCache = () => caches.match("./index.html", { ignoreSearch: true })
    .then((c) => c || caches.match("./", { ignoreSearch: true }));
  // Navegação do app shell: rede primeiro com timeout (lie-fi/captive portal
  // não prendem nem envenenam o cache: HTML de rede NUNCA é gravado aqui;
  // quem atualiza o shell é o precache da versão nova do SW).
  if (event.request.mode === "navigate" &&
      (/\/voo-divertido\/(index\.html)?$/.test(url.pathname))) {
    const rede = fetch(event.request).then((resposta) => {
      const tipo = resposta.headers.get("content-type") || "";
      if (!resposta.ok || resposta.redirected || resposta.type !== "basic" ||
          !tipo.includes("text/html")) throw new Error("resposta inválida");
      return resposta;
    });
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), 3500));
    event.respondWith(Promise.race([rede, timeout]).catch(doCache));
    return;
  }
  if (event.request.mode === "navigate") return;
  // Assets do app shell: cache primeiro + revalidação em segundo plano.
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((emCache) => {
      const limpa = url.origin + url.pathname;
      const rede = fetch(event.request).then((resposta) => {
        if (resposta.ok && resposta.type === "basic" && !resposta.redirected) {
          const copia = resposta.clone();
          return caches.open(CACHE).then((cache) => cache.put(limpa, copia))
            .then(() => resposta);
        }
        return resposta;
      }).catch(() => emCache || new Response("", { status: 503 }));
      if (emCache) { event.waitUntil(rede.catch(() => {})); return emCache; }
      return rede;
    })
  );
});
