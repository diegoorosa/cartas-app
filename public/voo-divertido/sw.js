/* Voo Divertido — service worker v19: cache-first seguro do app shell.
   Painel admin e API nunca entram no cache (dado do painel é só da sessão).
   Anti cache-poisoning: NADA entra no cache sem validar ok + não-redirecionado
   + type "basic" + content-type esperado (captive portal/proxy que devolve
   HTML de login no lugar de ícone/manifest não envenena o offline).
   Ao publicar versão nova: subir o número do CACHE aqui E no btnBaixarTudo
   do index.html (mesmo nome), senão quem já baixou fica na versão antiga. */
const CACHE = "voo-divertido-v19";
const ARQUIVOS = ["./","./index.html","./manifest.webmanifest","./icon.svg","./icon-192.svg","./icon-512.svg","./icon-maskable-512.svg"];
function tipoEsperado(pathname) {
  if (pathname.endsWith(".webmanifest")) return ["application/manifest+json", "application/json"];
  if (pathname.endsWith(".svg")) return ["image/svg+xml"];
  if (pathname.endsWith(".png")) return ["image/png"];
  return ["text/html"]; // "./", "./index.html" e navegação do shell
}
function respostaValida(resposta, pathname) {
  const tipo = (resposta.headers.get("content-type") || "").toLowerCase();
  return resposta.ok && !resposta.redirected && resposta.type === "basic" &&
    tipoEsperado(pathname).some((t) => tipo.includes(t));
}
async function buscarEGuardar(cache, arquivo) {
  const url = new URL(arquivo, self.location.href);
  const resposta = await fetch(url.href, { cache: "reload" });
  if (!respostaValida(resposta, url.pathname)) throw new Error("resposta inválida: " + arquivo);
  await cache.put(arquivo, resposta.clone());
  return resposta;
}
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then(async (cache) => {
    // App shell é obrigatório: sem ./ e ./index.html válidos a instalação
    // FALHA e o cache anterior (que funciona offline) continua valendo.
    await Promise.all(["./", "./index.html"].map((a) => buscarEGuardar(cache, a)));
    // Ícone/manifest podem falhar sem derrubar a instalação.
    await Promise.allSettled(ARQUIVOS.slice(2).map((a) => buscarEGuardar(cache, a)));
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
  // Navegação do app shell (com ou sem barra final): rede primeiro com
  // timeout (lie-fi/captive portal não prendem nem envenenam o cache: HTML
  // de rede NUNCA é gravado aqui; quem atualiza o shell é o precache da
  // versão nova do SW).
  if (event.request.mode === "navigate" &&
      (/\/voo-divertido(\/index\.html|\/)?$/.test(url.pathname))) {
    const rede = fetch(event.request).then((resposta) => {
      if (!respostaValida(resposta, url.pathname)) throw new Error("resposta inválida");
      return resposta;
    });
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), 3500));
    event.respondWith(Promise.race([rede, timeout]).catch(doCache));
    return;
  }
  if (event.request.mode === "navigate") return;
  // Assets do app shell: cache primeiro + revalidação em segundo plano,
  // gravando só resposta validada (content-type do arquivo pedido).
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((emCache) => {
      const limpa = url.origin + url.pathname;
      const rede = fetch(event.request).then((resposta) => {
        if (respostaValida(resposta, url.pathname)) {
          const copia = resposta.clone();
          return caches.open(CACHE).then((cache) => cache.put(limpa, copia))
            .then(() => resposta);
        }
        return emCache || resposta; // inválida não substitui o que já funciona
      }).catch(() => emCache || new Response("", { status: 503 }));
      if (emCache) { event.waitUntil(rede.catch(() => {})); return emCache; }
      return rede;
    })
  );
});
