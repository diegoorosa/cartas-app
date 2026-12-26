(function () {
    var p = new URLSearchParams(location.search);
    var utm = {
        source: p.get('utm_source') || sessionStorage.getItem('utm_source') || '',
        medium: p.get('utm_medium') || sessionStorage.getItem('utm_medium') || '',
        campaign: p.get('utm_campaign') || sessionStorage.getItem('utm_campaign') || '',
        term: p.get('utm_term') || sessionStorage.getItem('utm_term') || '',
        content: p.get('utm_content') || sessionStorage.getItem('utm_content') || ''
    };
    Object.keys(utm).forEach(function (k) { sessionStorage.setItem('utm_' + k, utm[k]); });

    // Programa de afiliados: captura ?ref=CODIGO e guarda por 30 dias.
    // O último link clicado vale. Não altera preço nem fluxo de compra.
    try {
        var refParam = (p.get('ref') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 24);
        var salvo = null;
        try { salvo = JSON.parse(localStorage.getItem('cartasapp_ref') || 'null'); } catch (e) {}
        if (refParam) {
            localStorage.setItem('cartasapp_ref', JSON.stringify({ ref: refParam, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 }));
            utm.ref = refParam;
            if (!sessionStorage.getItem('cartasapp_ref_click_' + refParam)) {
                sessionStorage.setItem('cartasapp_ref_click_' + refParam, '1');
                fetch('/api/capture-lead', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ acao: 'afiliado-clique', ref: refParam, pagina: location.pathname })
                }).catch(function () {});
            }
        } else if (salvo && salvo.ref && salvo.exp > Date.now()) {
            utm.ref = salvo.ref;
        }
    } catch (e) { /* rastreio nunca quebra a página */ }

    localStorage.setItem('utm', JSON.stringify(utm));
    window.LMUTM = { get: function () { try { return JSON.parse(localStorage.getItem('utm') || '{}'); } catch (e) { return {}; } } };
})();
