// Theme toggle
function toggleTheme() {
  const html = document.documentElement;
  const currentTheme = html.getAttribute('data-theme');
  const newTheme = currentTheme === 'light' ? 'dark' : 'light';
  html.setAttribute('data-theme', newTheme);
  localStorage.setItem('theme', newTheme);
}

// Load saved theme
(function () {
  const savedTheme = localStorage.getItem('theme');
  if (savedTheme) {
    document.documentElement.setAttribute('data-theme', savedTheme);
  } else {
    document.documentElement.setAttribute('data-theme', 'light');
  }
})();

// --- Banner de Cookies "Nano" ---
document.addEventListener('DOMContentLoaded', function () {
  if (!localStorage.getItem('cookies_accepted')) {
    const style = document.createElement('style');
    // CSS Otimizado para ser BEM MENOR
    style.innerHTML = `
      #cookie-banner {
        position: fixed;
        bottom: 10px; /* Mais colado no fundo */
        left: 50%;
        transform: translateX(-50%);
        background: rgba(15, 23, 42, 0.95);
        color: white;
        padding: 6px 14px; /* Bem mais fino */
        border-radius: 50px;
        display: none;
        align-items: center;
        gap: 12px;
        box-shadow: 0 4px 12px rgba(0,0,0,0.2);
        z-index: 99999;
        font-size: 11px; /* Letra menor */
        width: auto; /* Largura automática */
        max-width: 90%;
        border: 1px solid rgba(255,255,255,0.1);
        backdrop-filter: blur(4px);
        font-family: sans-serif;
        opacity: 0;
        transition: opacity 0.5s ease;
        white-space: nowrap; /* Tenta manter em uma linha */
      }
      #cookie-banner.visible { display: flex; opacity: 1; }
      #cookie-banner p { margin: 0; }
      #cookie-banner a { color: #60a5fa; text-decoration: underline; }
      #cookie-banner button {
        background: white; color: #0f172a; border: none;
        padding: 4px 12px; border-radius: 20px;
        font-weight: 700; cursor: pointer; font-size: 10px;
        white-space: nowrap;
      }
      @media (max-width: 480px) {
        #cookie-banner {
            white-space: normal; /* No celular quebra linha se precisar */
            text-align: center;
            width: 90%;
            bottom: 15px;
        }
      }
    `;
    document.head.appendChild(style);

    var bannerHTML = `
      <div id="cookie-banner">
        <p>Usamos cookies para melhorar sua experiência. <a href="/privacidade.html">Política de Privacidade</a>.</p>
        <button id="btn-accept-cookies">OK</button>
      </div>
    `;

    document.body.insertAdjacentHTML('beforeend', bannerHTML);

    setTimeout(function() {
        const banner = document.getElementById('cookie-banner');
        if(banner) banner.classList.add('visible');
    }, 2000); // 2 segundos de atraso

    document.getElementById('btn-accept-cookies').addEventListener('click', function () {
      localStorage.setItem('cookies_accepted', 'true');
      const banner = document.getElementById('cookie-banner');
      banner.style.opacity = '0';
      setTimeout(() => banner.remove(), 500);
    });
  }
});

// --- Prévia do documento: folha A4, toque amplia, sem copiar ---
document.addEventListener('DOMContentLoaded', function () {
  var sheets = document.querySelectorAll('#previewBox, #a_previewBox, #c_previewBox, #ps_previewBox');
  if (!sheets.length) return;
  sheets.forEach(function (sheet) {
    var wrap = sheet.closest('#previewWrap, #a_previewWrap, #c_previewWrap, #ps_previewWrap') || sheet.parentElement;
    // Bloqueio de cópia só dentro da folha
    ['copy', 'cut', 'contextmenu', 'selectstart', 'dragstart'].forEach(function (ev) {
      sheet.addEventListener(ev, function (e) { e.preventDefault(); return false; });
    });
    // Toque/clique amplia e volta (ignora cliques em links/botões, se houver)
    sheet.addEventListener('click', function (e) {
      if (e.target.closest('a, button')) return;
      if (wrap) wrap.classList.toggle('preview-zoomed');
    });
    // Dica de ampliação, logo abaixo da folha
    if (wrap && !wrap.querySelector('.preview-zoom-hint')) {
      var hint = document.createElement('p');
      hint.className = 'preview-zoom-hint';
      hint.textContent = 'Toque na folha para ampliar e ler melhor.';
      sheet.insertAdjacentElement('afterend', hint);
    }
    // Limpeza do conteúdo gerado: caixa verde duplicada dentro da folha sai
    // (a caixa verde oficial fica fora, abaixo da folha) e o rodapé encolhe.
    function limpar() {
      sheet.querySelectorAll('div').forEach(function (d) {
        var t = (d.textContent || '').trim();
        if (/^Prévia completa do seu documento\./.test(t) && d.children.length <= 2) {
          d.remove();
        } else if (/^Pré-visualização gerada por CartasApp/.test(t)) {
          d.classList.add('preview-sheet-footer');
        }
      });
      // Subtítulo do cabeçalho (ex.: "Conforme Resolução CNJ..."): marca para
      // o CSS deixar menor e centralizado sob o título.
      sheet.querySelectorAll('div').forEach(function (d) {
        if (!d.querySelector(':scope > h1, :scope > h2, :scope > h3')) return;
        d.querySelectorAll(':scope > p').forEach(function (p) {
          p.classList.add('preview-doc-subtitle');
        });
      });
      // Bloco de assinatura centralizado (linha, nome e firma reconhecida).
      sheet.querySelectorAll('.preview-sig-line').forEach(function (line) {
        var parent = line.parentElement;
        if (!parent || parent === sheet) {
          // Prévia em texto puro: a linha é filha direta da folha e o nome
          // vem em nós de texto depois dela. Agrupa linha + linhas seguintes
          // num bloco centralizado, parando no próximo elemento de bloco.
          if (line.closest('.preview-sig-block')) return;
          var block = document.createElement('div');
          block.className = 'preview-sig-block';
          line.parentNode.insertBefore(block, line);
          block.appendChild(line);
          var node = block.nextSibling;
          while (node) {
            var next = node.nextSibling;
            if (node.nodeType === 3) {
              node.textContent.split('\n').forEach(function (part) {
                var t = part.trim();
                if (!t) return;
                var p = document.createElement('p');
                p.textContent = t;
                block.appendChild(p);
              });
              node.remove();
            } else if (node.nodeName === 'BR') {
              node.remove();
            } else {
              break;
            }
            node = next;
          }
        } else {
          parent.classList.add('preview-sig-block');
        }
      });
    }
    limpar();
    new MutationObserver(limpar).observe(sheet, { childList: true, subtree: true });
  });
});

// --- Layout dos guias v2 (2026-12-18): marca a página de guia, monta o
// hero dos guias novos (título solto) e injeta o índice lateral a partir
// dos h2 do corpo. Só roda em página de guia; formulários, calculadoras,
// viagem.html e home não são tocados.
document.addEventListener('DOMContentLoaded', function () {
  var container = document.querySelector('.article-page .article-container');
  var isGuide = !!container;
  if (!container) {
    var loose = document.querySelector('.article-container > .article-title');
    if (loose) {
      container = loose.parentElement;
      isGuide = true;
      // Guias novos: breadcrumb + título soltos viram o hero navy.
      if (!container.querySelector(':scope > .article-header')) {
        var header = document.createElement('div');
        header.className = 'article-header';
        container.insertBefore(header, container.firstChild);
        var node = header.nextSibling;
        while (node && !(node.nodeType === 1 && node.classList.contains('article-body'))) {
          var next = node.nextSibling;
          header.appendChild(node);
          node = next;
        }
      }
    }
  }
  if (!isGuide || !container) return;
  document.body.classList.add('guide-v2');

  var body = container.querySelector(':scope > .article-body');
  if (!body) return;
  var heads = body.querySelectorAll(':scope > h2');
  if (heads.length < 3) return;

  var aside = document.createElement('aside');
  aside.className = 'guide-aside';
  var nav = document.createElement('nav');
  nav.className = 'guide-toc';
  nav.setAttribute('aria-label', 'Índice do guia');
  var h4 = document.createElement('h4');
  h4.textContent = 'Neste guia';
  nav.appendChild(h4);

  heads.forEach(function (h, i) {
    if (!h.id) h.id = 'secao-' + (i + 1);
    var a = document.createElement('a');
    a.href = '#' + h.id;
    a.textContent = h.textContent.trim();
    nav.appendChild(a);
  });
  aside.appendChild(nav);
  container.appendChild(aside);
  container.classList.add('guide-grid');
});

// --- Botão de tema em todas as páginas (2026-12-19) ---
// Páginas sem botão no HTML ganham um idêntico ao padrão (.btn-theme 🌙)
// dentro da .nav-actions da topbar; sem topbar, botão fixo no canto.
// Não toca formulário, checkout nem checkbox: só adiciona o botão no header.
document.addEventListener('DOMContentLoaded', function () {
  function icone() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? '☀️' : '🌙';
  }
  var existentes = document.querySelectorAll('.btn-theme, .hv-themebtn, [onclick*="toggleTheme"]');
  existentes.forEach(function (b) { b.textContent = icone(); });
  if (existentes.length) {
    existentes.forEach(function (b) {
      b.addEventListener('click', function () {
        setTimeout(function () {
          existentes.forEach(function (x) { x.textContent = icone(); });
        }, 0);
      });
    });
    return;
  }
  var btn = document.createElement('button');
  btn.className = 'btn-theme';
  btn.type = 'button';
  btn.setAttribute('aria-label', 'Alternar tema');
  btn.textContent = icone();
  btn.style.cssText = 'background: transparent; border: 1px solid var(--border, #e2e8f0); color: var(--text-primary, inherit); width: 38px; height: 38px; border-radius: 50%; display: flex; align-items: center; justify-content: center; cursor: pointer; transition: all 0.2s; font-size: 16px; flex: none;';
  btn.addEventListener('click', function () {
    toggleTheme();
    btn.textContent = icone();
  });
  var destino = document.querySelector('.nav-actions') ||
    document.querySelector('.hv-topbar-in') ||
    document.querySelector('.navbar-content');
  if (destino) {
    destino.appendChild(btn);
  } else {
    btn.style.position = 'fixed';
    btn.style.top = '12px';
    btn.style.right = '12px';
    btn.style.zIndex = '9999';
    btn.style.background = 'var(--bg-card, var(--bg, #fff))';
    document.body.appendChild(btn);
  }
});
