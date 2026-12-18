(function () {
    var KEY_GEN = 'lm:generated:v1';
    var TTL = 1000 * 60 * 60 * 24 * 7;
    var WHATSAPP = '5547988616874';

    function saveGeneratedDoc(state) { localStorage.setItem(KEY_GEN, JSON.stringify(Object.assign({}, state, { ts: Date.now() }))); }
    function loadGeneratedDoc() { var raw = localStorage.getItem(KEY_GEN); if (!raw) return null; try { var o = JSON.parse(raw); if (Date.now() - o.ts > TTL) { localStorage.removeItem(KEY_GEN); return null; } return o; } catch (e) { localStorage.removeItem(KEY_GEN); return null; } }
    function clearGeneratedDoc() { localStorage.removeItem(KEY_GEN); }
    
    function ensureHtml2pdf() { return new Promise(function (res) { if (window.html2pdf) { res(); return; } if (document.getElementById('lm-html2pdf')) { var i = setInterval(function () { if (window.html2pdf) { clearInterval(i); res(); } }, 50); return; } var sc = document.createElement('script'); sc.id = 'lm-html2pdf'; sc.src = 'https://cdn.jsdelivr.net/npm/html2pdf.js@0.10.1/dist/html2pdf.bundle.min.js'; sc.onload = function () { res(); }; document.head.appendChild(sc); }); }
    
    // O corpo do documento é justificado (text-align:justify). Quando a linha de
    // assinatura é curta (ex.: "Diego Rosa" / "CPF: 009.714.039-29"), o Word e o
    // PDF esticam o texto até as duas margens. Esta função marca o parágrafo da
    // assinatura (o que tem a linha de underscores "____") para ficar alinhado à
    // esquerda, sem recuo de primeira linha — o resto do texto continua justificado.
    function leftAlignSignatureBlocks(html) {
        try {
            if (!html || typeof document === 'undefined') return html;
            var wrap = document.createElement('div');
            wrap.innerHTML = html;
            var paras = wrap.querySelectorAll('p');
            for (var i = 0; i < paras.length; i++) {
                var p = paras[i];
                if (/_{5,}/.test(p.textContent || '')) {
                    var prev = p.getAttribute('style') || '';
                    if (prev && prev.charAt(prev.length - 1) !== ';') prev += ';';
                    p.setAttribute('style', prev + 'text-align:left;text-indent:0;');
                }
            }
            return wrap.innerHTML;
        } catch (e) {
            return html;
        }
    }


    // Título único do documento — mesma regra na prévia, na recuperação, no
    // PDF e no DOC. Prioridade: (1) título explícito do servidor (saudacao,
    // ex.: 'RECIBO'); (2) slug/tipo; (3) palavras-chave no texto. Saudações
    // que não são títulos (ex.: 'Ao Ilmo. Sr. Diretor...', 'À empresa X...')
    // caem para o slug/palavras-chave.
    var TITULOS_EXPLICITOS = {
        'RECIBO': 'RECIBO',
        'PROCURAÇÃO SIMPLES': 'PROCURAÇÃO SIMPLES',
        'DISTRATO DE CONTRATO': 'DISTRATO DE CONTRATO',
        'NOTIFICAÇÃO EXTRAJUDICIAL': 'NOTIFICAÇÃO EXTRAJUDICIAL',
        'AUTORIZAÇÃO DE VIAGEM': 'AUTORIZAÇÃO DE VIAGEM',
        'RECURSO DE MULTA': 'RECURSO DE MULTA',
        'SOLICITAÇÃO DE REEMBOLSO': 'SOLICITAÇÃO DE REEMBOLSO',
        'RECLAMAÇÃO DE BAGAGEM': 'RECLAMAÇÃO DE BAGAGEM'
    };
    var TITULOS_SLUG = {
        'recibo': 'RECIBO',
        'acordo-confissao-divida': 'ACORDO E CONFISSÃO DE DÍVIDA',
        'autorizacao-passeio-escolar': 'AUTORIZAÇÃO PARA PASSEIO ESCOLAR',
        'autorizacao-retirada-crianca-escola': 'AUTORIZAÇÃO PARA RETIRADA DE CRIANÇA NA ESCOLA',
        'termo-vistoria-imovel': 'TERMO DE VISTORIA DE IMÓVEL',
        'pedido-demissao': 'PEDIDO DE DEMISSÃO',
        'termo-entrega-chaves': 'TERMO DE ENTREGA DE CHAVES',
        'autorizacao-atendimento-medico-menor': 'AUTORIZAÇÃO PARA ATENDIMENTO MÉDICO DE MENOR',
        'declaracao-renda-autonomo': 'DECLARAÇÃO DE RENDA — AUTÔNOMO',
        'declaracao-comparecimento': 'DECLARAÇÃO DE COMPARECIMENTO',
        'declaracao-hipossuficiencia': 'DECLARAÇÃO DE HIPOSSUFICIÊNCIA',
        'contrato-prestacao-servicos': 'CONTRATO DE PRESTAÇÃO DE SERVIÇOS',
        'procuracao': 'PROCURAÇÃO SIMPLES',
        'procuracao-simples': 'PROCURAÇÃO SIMPLES',
        'distrato': 'DISTRATO DE CONTRATO',
        'notificacao': 'NOTIFICAÇÃO EXTRAJUDICIAL',
        'notificacao-extrajudicial': 'NOTIFICAÇÃO EXTRAJUDICIAL',
        'cobranca': 'NOTIFICAÇÃO EXTRAJUDICIAL',
        'multa': 'RECURSO DE MULTA',
        'viagem': 'AUTORIZAÇÃO DE VIAGEM',
        'autorizacao-viagem-menor': 'AUTORIZAÇÃO DE VIAGEM',
        'reembolso': 'SOLICITAÇÃO DE REEMBOLSO',
        'reembolso-passagem': 'SOLICITAÇÃO DE REEMBOLSO',
        'reembolso-cancelamento-passagem': 'SOLICITAÇÃO DE REEMBOLSO',
        'bagagem': 'RECLAMAÇÃO DE BAGAGEM',
        'contestacao': 'CONTESTAÇÃO DE COBRANÇA',
        'contestacao-cartao': 'CONTESTAÇÃO DE COBRANÇA',
        'negativacao': 'CARTA — NEGATIVAÇÃO INDEVIDA',
        'negativacao-indevida': 'CARTA — NEGATIVAÇÃO INDEVIDA',
        'plano-saude': 'RECLAMAÇÃO — NEGATIVA DE ATENDIMENTO (PLANO DE SAÚDE)',
        'plano-saude-negativa': 'RECLAMAÇÃO — NEGATIVA DE ATENDIMENTO (PLANO DE SAÚDE)',
        'arrependimento': 'CARTA — DIREITO DE ARREPENDIMENTO',
        'arrependimento-compra-online': 'CARTA — DIREITO DE ARREPENDIMENTO',
        'ecommerce': 'RECLAMAÇÃO — E-COMMERCE',
        'consumo': 'NOTIFICAÇÃO EXTRAJUDICIAL',
        'consumo-generico': 'NOTIFICAÇÃO EXTRAJUDICIAL',
        'cancelamento': 'CARTA DE CANCELAMENTO'
    };
    function detectarTituloDoc(tituloExplicito, html, slugHint) {
        if (tituloExplicito) {
            var t = String(tituloExplicito).trim().toUpperCase();
            if (TITULOS_EXPLICITOS[t]) return TITULOS_EXPLICITOS[t];
        }
        if (slugHint) {
            var s = String(slugHint).trim().toLowerCase().replace(/_/g, '-');
            if (TITULOS_SLUG[s]) return TITULOS_SLUG[s];
            var partes = s.split('-');
            for (var i = 0; i < partes.length; i++) {
                if (TITULOS_SLUG[partes[i]]) return TITULOS_SLUG[partes[i]];
            }
        }
        var lower = (html || '').toLowerCase();
        if (lower.indexOf('auto de infração') !== -1 || lower.indexOf('autuação de trânsito') !== -1 || lower.indexOf('cnh nº') !== -1) return 'RECURSO DE MULTA';
        if (lower.indexOf('viagem internacional') !== -1) return 'AUTORIZAÇÃO DE VIAGEM INTERNACIONAL';
        if (lower.indexOf('viagem nacional') !== -1) return 'AUTORIZAÇÃO DE VIAGEM NACIONAL';
        if (lower.indexOf('menor') !== -1 || lower.indexOf('responsáve') !== -1) return 'AUTORIZAÇÃO DE VIAGEM';
        if (lower.indexOf('reembolso') !== -1) return 'SOLICITAÇÃO DE REEMBOLSO';
        if (lower.indexOf('bagagem') !== -1) return 'RECLAMAÇÃO DE BAGAGEM';
        if (lower.indexOf('notificação extrajudicial') !== -1 || lower.indexOf('notificante (credor)') !== -1 || lower.indexOf('artigo 389') !== -1 || lower.indexOf('artigo 395') !== -1 || lower.indexOf('chave pix para quitação') !== -1) return 'NOTIFICAÇÃO EXTRAJUDICIAL';
        if (lower.indexOf('recibo') !== -1) return 'RECIBO';
        if (lower.indexOf('procuração') !== -1) return 'PROCURAÇÃO SIMPLES';
        if (lower.indexOf('distrato') !== -1) return 'DISTRATO DE CONTRATO';
        if (lower.indexOf('contestação') !== -1 || lower.indexOf('contestacao') !== -1) return 'CONTESTAÇÃO DE COBRANÇA';
        if (lower.indexOf('negativação') !== -1 || lower.indexOf('negativacao') !== -1) return 'CARTA — NEGATIVAÇÃO INDEVIDA';
        if (lower.indexOf('plano de saúde') !== -1) return 'RECLAMAÇÃO — NEGATIVA DE ATENDIMENTO (PLANO DE SAÚDE)';
        if (lower.indexOf('arrependimento') !== -1) return 'CARTA — DIREITO DE ARREPENDIMENTO';
        if (lower.indexOf('cancelamento') !== -1) return 'CARTA DE CANCELAMENTO';
        return 'MODELO DE DOCUMENTO';
    }

    // O fechamento é um único <p> com <br/> — se o Word/PDF quebrar a página
    // no meio dele, a assinatura fica separada da data. Envolve o parágrafo
    // da assinatura (o último <p> com a linha de underscores) num bloco que
    // não pode ser dividido entre páginas.
    function protegerBlocoAssinatura(html) {
        try {
            if (!html || typeof document === 'undefined') return html;
            var wrap = document.createElement('div');
            wrap.innerHTML = html;
            var paras = wrap.querySelectorAll('p');
            for (var i = paras.length - 1; i >= 0; i--) {
                if (/_{5,}/.test(paras[i].textContent || '')) {
                    var div = document.createElement('div');
                    div.setAttribute('style', 'page-break-inside:avoid;break-inside:avoid;');
                    paras[i].parentNode.insertBefore(div, paras[i]);
                    div.appendChild(paras[i]);
                    break;
                }
            }
            return wrap.innerHTML;
        } catch (e) {
            return html;
        }
    }

    function downloadDocFromHtml(html, filename, tituloExplicito, slugHint) {
        // Usa o MESMO conteúdo visual do PDF (título, bordas, subtítulo, rodapé)
        html = leftAlignSignatureBlocks(html);
        html = protegerBlocoAssinatura(html);
        var tituloViagem = detectarTituloDoc(tituloExplicito, html, slugHint);

        var full = '<html><head><meta charset="utf-8"><style>body{background:#fff;color:#000;font:12pt "Times New Roman",Times,Georgia,serif;line-height:1.6;margin:0;padding:18mm;box-sizing:border-box}@page{margin:18mm}div.doc-page{padding:4mm;border:2px solid #000}div.doc-frame{border:1px solid #000;padding:8mm 8mm 10mm}.doc-header{text-align:center;border-bottom:2px solid #000;padding-bottom:6px;margin-bottom:14px}.doc-header h1{font-size:16pt;margin:0;text-transform:uppercase;letter-spacing:1px;font-weight:bold}.doc-header p{font-size:8pt;margin:1px 0 0;font-style:italic}.doc-body{text-align:justify}.doc-body p{margin:0 0 12pt;text-indent:1.25cm}.doc-body p:first-child{text-indent:0}.doc-footer{margin-top:14px;border-top:1px dashed #666;padding-top:3px;text-align:center;font-size:8pt;color:#444}</style></head><body><div class="doc-page"><div class="doc-frame"><div class="doc-header"><h1>' + tituloViagem + '</h1>' + (tituloViagem.indexOf('AUTORIZAÇÃO DE VIAGEM') === 0 ? '<p>Conforme Resolução CNJ nº 295/2019</p>' : '') + '</div><div class="doc-body">' + html + '</div><div class="doc-footer">Este documento foi gerado digitalmente através da plataforma <strong>CartasApp.com.br</strong>.<br>Para validade legal, é necessário o reconhecimento de firma em cartório presencial.</div></div></div></body></html>';
        var blob = new Blob(['\ufeff', full], { type: 'application/msword' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = (filename || 'documento') + '.doc';
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    }

    function downloadPdfFromHtml(html, filename, tituloExplicito, slugHint) {
        html = leftAlignSignatureBlocks(html);
        html = protegerBlocoAssinatura(html);
        ensureHtml2pdf().then(function () {
            // DETECTA SE É CELULAR (Android, iOS ou tela pequena)
            var isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) || window.innerWidth < 800;
            var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.userAgent.includes('Mac') && 'ontouchend' in document);

            // DETECTA TÍTULO pelo conteúdo real do documento (nesta função o texto final já chegou, não é placeholder)
            var htmlLower = html.toLowerCase();
            var tituloViagem = detectarTituloDoc(tituloExplicito, html, slugHint);

            var host = document.createElement('div');
            host.style.position = 'fixed'; host.style.left = '-10000px'; host.style.top = '-10000px';

            // --- CONFIGURAÇÕES HÍBRIDAS ---
            
            // CONFIGURAÇÃO PC (PREMIUM) - Mais espaçada e elegante
            var stylePC = `
                width: 210mm;
                min-height: 296mm; 
                padding: 20mm; 
                box-sizing: border-box;
                background: #fff;
                color: #000;
                font-family: 'Times New Roman', Times, serif;
                font-size: 11pt; 
                line-height: 1.4;
                position: relative;
            `;

            // CONFIGURAÇÃO MOBILE (COMPACTA) - Para caber tudo em UMA folha A4
            var styleMobile = `
                width: 210mm;
                min-height: auto;
                padding: 10mm 12mm;
                box-sizing: border-box;
                background: #fff;
                color: #000;
                font-family: 'Times New Roman', Times, serif;
                font-size: 9pt;
                line-height: 1.2;
                position: relative;
            `;

            // Escolhe o estilo baseado no dispositivo
            var finalPageStyle = isMobile ? styleMobile : stylePC;
            
            // Ajusta tamanho da fonte do título também
            var h1Size = isMobile ? '12pt' : '16pt';
            var iconSize = isMobile ? '24px' : '32px';
            var borderMargin = isMobile ? '4mm' : '8mm';
            var borderMargin2 = isMobile ? '5mm' : '9mm';

            var content = `
                <div id="p" style="${finalPageStyle}">

                    <div style="position: absolute; top: ${borderMargin}; left: ${borderMargin}; right: ${borderMargin}; bottom: ${borderMargin}; border: 2px solid #000; pointer-events: none; z-index: 0;"></div>
                    <div style="position: absolute; top: ${borderMargin2}; left: ${borderMargin2}; right: ${borderMargin2}; bottom: ${borderMargin2}; border: 1px solid #000; pointer-events: none; z-index: 0;"></div>

                    <div style="position: relative; z-index: 1;">

                        <div style="text-align: center; border-bottom: 2px solid #000; padding-bottom: 4px; margin-bottom: ${isMobile ? '8px' : '15px'};">
                            <div style="font-size: ${iconSize}; line-height: 1; margin-bottom: ${isMobile ? '1px' : '2px'};">⚖️</div>
                            <h1 style="font-size: ${h1Size}; margin: 0; text-transform: uppercase; letter-spacing: 1px; font-weight: bold;">${tituloViagem}</h1>
                            ${tituloViagem.indexOf('AUTORIZAÇÃO DE VIAGEM') === 0 ? '<p style="font-size: 7pt; margin: 1px 0 0 0; font-style: italic;">Conforme Resolução CNJ nº 295/2019</p>' : ''}
                        </div>

                        <div style="text-align: justify; min-height: auto;">
                            <style>#p p{margin:0 0 ${isMobile ? '8pt' : '12pt'} 0;text-indent:${isMobile ? '0.8cm' : '1.25cm'}}#p p:first-child{text-indent:0}</style>
                            ${html}
                        </div>

                        <div style="margin-top: ${isMobile ? '8px' : '15px'}; border-top: 1px dashed #666; padding-top: 3px; text-align: center; font-size: ${isMobile ? '7pt' : '8pt'}; color: #444;">
                            Este documento foi gerado digitalmente através da plataforma <strong>CartasApp.com.br</strong>.<br>
                            Para validade legal, é necessário o reconhecimento de firma em cartório presencial.
                        </div>

                    </div>
                </div>
            `;

            host.innerHTML = content;
            document.body.appendChild(host);
            var node = host.querySelector('#p');

            var opt = {
                margin: 0,
                filename: (filename || 'documento') + '.pdf',
                image: { type: 'jpeg', quality: 0.98 },
                html2canvas: {
                    scale: 2,
                    useCORS: true,
                    backgroundColor: '#ffffff',
                    scrollY: 0,
                    windowHeight: node.scrollHeight
                },
                jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
                pagebreak: { mode: ['avoid-all', 'css', 'legacy'] }
            };

            html2pdf().set(opt).from(node).toPdf().get('pdf').then(function (pdf) {
                var blob = pdf.output('blob');
                function saveBlob() {
                    var url = URL.createObjectURL(blob);
                    var a = document.createElement('a');
                    a.href = url; a.download = (filename || 'documento') + '.pdf';
                    document.body.appendChild(a); a.click(); a.remove();
                    setTimeout(function () { URL.revokeObjectURL(url); host.remove(); }, 1200);
                }
                if (isIOS && navigator.share && window.File) {
                    try {
                        var file = new File([blob], (filename || 'documento') + '.pdf', { type: 'application/pdf' });
                        navigator.share({ files: [file], title: (filename || 'documento') }).catch(saveBlob).finally(function () { host.remove(); });
                    } catch (e) { saveBlob(); }
                } else {
                    saveBlob();
                }
            }).catch(function (err) { console.error(err); host.remove(); });
        });
    }

    function injectStyles() { if (document.getElementById('lm-rec-css')) return; var s = document.createElement('style'); s.id = 'lm-rec-css'; s.textContent = '.lm-modal{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:9999}.lm-card{background:#111;color:#fff;border:1px solid #333;border-radius:10px;max-width:520px;width:92%;padding:18px;box-shadow:0 10px 30px rgba(0,0,0,.4);font:14px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Ubuntu,Arial}.lm-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.btn{padding:10px 14px;border-radius:8px;border:1px solid #444;background:#1e1e1e;color:#fff;cursor:pointer}.btn-primary{background:#2563eb;border-color:#1d4ed8}.btn-green{background:#22c55e;border-color:#16a34a}.btn-outline{background:transparent}'; document.head.appendChild(s); }
    function offerRecover() { var state = loadGeneratedDoc(); if (!state) return; injectStyles(); var n = (state && state.meta && state.meta.filename) || 'documento'; var t = (state && state.meta && state.meta.type) || ''; var id = (state && state.meta && state.meta.orderId) || ''; var modal = document.createElement('div'); modal.className = 'lm-modal'; modal.innerHTML = '<div class="lm-card"><h3 style="margin:0 0 8px">Documento encontrado</h3><p>Temos um documento ' + (t ? ('(' + t + ') ') : '') + 'gerado recentemente' + (id ? (' • Pedido: ' + id) : '') + '. Deseja recuperar?</p><div class="lm-actions"><button class="btn btn-primary" id="lm-rec-doc">Baixar DOC</button><button class="btn" id="lm-rec-pdf">Baixar PDF</button><a class="btn btn-green" id="lm-rec-wa" target="_blank" rel="noopener">WhatsApp</a><button class="btn btn-outline" id="lm-rec-clear">Descartar</button></div></div>'; document.body.appendChild(modal); document.getElementById('lm-rec-wa').href = 'https://wa.me/' + WHATSAPP + '?text=' + encodeURIComponent('Oi! Preciso de ajuda com meu documento. Tipo: ' + t + ' | Pedido: ' + id); document.getElementById('lm-rec-doc').onclick = function () { downloadDocFromHtml(state.html, n, state.meta && state.meta.titulo, state.meta && state.meta.type); }; document.getElementById('lm-rec-pdf').onclick = function () { downloadPdfFromHtml(state.html, n, state.meta && state.meta.titulo, state.meta && state.meta.type); }; document.getElementById('lm-rec-clear').onclick = function () { clearGeneratedDoc(); modal.remove(); }; modal.onclick = function (e) { if (e.target === modal) modal.remove(); }; }
    window.LMRecovery = { saveGeneratedDoc: saveGeneratedDoc, offerRecover: offerRecover, clearGeneratedDoc: clearGeneratedDoc, pdf: downloadPdfFromHtml, doc: downloadDocFromHtml, detectarTitulo: detectarTituloDoc };
})();
