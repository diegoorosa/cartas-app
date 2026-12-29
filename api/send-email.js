const { createClient } = require('@supabase/supabase-js');
const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');

function normalizeEmail(v) {
  if (!v) return '';
  return String(v).trim().toLowerCase();
}

// Deriva a origem (protocolo + host) a partir dos headers da requisição.
// Garante que links de e-mail apontem para o domínio que está realmente
// no ar (ex.: vercel.app durante a migração, cartasapp.com.br depois do DNS).
function reqOriginFromHeaders(event) {
  const h = (event && event.headers) || {};
  const host = h['x-forwarded-host'] || h['host'] || '';
  const proto = h['x-forwarded-proto'] || 'https';
  return host ? `${proto}://${host}` : '';
}

// Slugs "produto principal" que não passam pelo catálogo genérico de slugs.js
const TOP_LEVEL_TITLES = {
  'autorizacao-viagem-menor': 'Autorização de Viagem para Menor',
  'recurso-multa-transito': 'Recurso de Multa de Trânsito',
  'reembolso-cancelamento-passagem': 'Reembolso de Passagem (Art. 740 CC)',
  'carta-bagagem': 'Carta de Bagagem Extraviada ou Danificada',
  'carta-consumo-generico': 'Notificação Extrajudicial de Consumo',
  'carta-ecommerce': 'Carta de Reclamação — E-commerce',
  'contrato-locacao-residencial': 'Contrato de Locação Residencial',
  'declaracao-residencia': 'Declaração de Residência'
};

function friendlyTitle(slug) {
  if (!slug) return 'Seu Documento';
  if (TOP_LEVEL_TITLES[slug]) return TOP_LEVEL_TITLES[slug];
  try {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'slugs.js'), 'utf8');
    const fn = new Function(`var window = {}; ${src}; return window.SLUGS;`);
    const found = fn().find((s) => s.slug === slug);
    if (found) return found.title;
  } catch (e) { /* segue pro fallback */ }
  return slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

exports.handler = async (event) => {
  console.log('[send-email] Iniciando...');

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  // Verifica autenticação interna (para webhooks, cron jobs, etc)
  const authHeader = event.headers['x-internal-secret'] || event.headers['authorization'];
  const INTERNAL_SECRET = process.env.INTERNAL_FUNCTION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  const isInternal = authHeader === INTERNAL_SECRET || authHeader === `Bearer ${INTERNAL_SECRET}`;

  try {
    const body = JSON.parse(event.body);
    const { order_id, email_to, recovery_mode, reminder_mode, coupon, final_price, checkout_url, slug, partial_recovery_mode, pos_venda_seguro_mode, download_link } = body;

    console.log(`[send-email] Modo: ${recovery_mode ? 'recuperação' : 'transacional'} | Email: ${email_to} | Order: ${order_id} | Internal: ${isInternal}`);

    if (!order_id || !email_to) {
      return { statusCode: 400, body: 'Faltando order_id ou email_to' };
    }

    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

    // Se não é chamada interna (ex: frontend success.html), valida que email_to corresponde ao pedido
    if (!isInternal) {
      // Busca o email original do checkout_intents ou generations
      let originalEmail = null;

      const { data: intent } = await supabase
        .from('checkout_intents')
        .select('payload')
        .eq('order_id', order_id)
        .maybeSingle();

      if (intent?.payload?.email) {
        originalEmail = normalizeEmail(intent.payload.email);
      } else if (intent?.payload?.email_cliente) {
        originalEmail = normalizeEmail(intent.payload.email_cliente);
      } else {
        // Fallback: busca no generations
        const { data: gen } = await supabase
          .from('generations')
          .select('input_json')
          .eq('order_id', order_id)
          .maybeSingle();
        if (gen?.input_json?.email) {
          originalEmail = normalizeEmail(gen.input_json.email);
        } else if (gen?.input_json?.email_cliente) {
          // Alguns payloads usam email_cliente (ex: viagem)
          originalEmail = normalizeEmail(gen.input_json.email_cliente);
        }
      }

      const requestedEmail = normalizeEmail(email_to);

      if (!originalEmail || requestedEmail !== originalEmail) {
        console.warn('[send-email] Email não confere com o do pedido', { requestedEmail, originalEmail });
        return { statusCode: 403, body: 'Não autorizado a enviar para este e-mail' };
      }

      console.log('[send-email] Validação de email OK para frontend:', requestedEmail);
    }
    const BASE_URL = reqOriginFromHeaders(event) || process.env.SITE_URL || 'https://www.cartasapp.com.br';
    const logoUrl = `${BASE_URL}/logo.png`;

    let subject, textBody, htmlBody;

    if (partial_recovery_mode) {
      // ========== EMAIL DE LEMBRETE PARCIAL (lead captado só no passo 1) ==========
      // NUNCA menciona prévia nem manda link de checkout: o documento ainda não existe.
      // O link volta ao formulário; no mesmo aparelho/navegador os dados já digitados
      // são restaurados pelo autosave (localStorage).
      const formLink = `${BASE_URL}/viagem.html?utm_source=email&utm_medium=recovery&utm_campaign=abandoned_cart_partial`;
      const docTitlePartial = slug ? friendlyTitle(slug) : 'Autorização de Viagem para Menor';

      subject = `Você começou sua "${docTitlePartial}" — continue de onde parou`;

      textBody = `Olá!\n\nVocê começou a preencher os dados para "${docTitlePartial}" no CartasApp, mas não concluiu.\n\nVolte ao formulário para continuar de onde parou: ${formLink}\n\nNo mesmo aparelho e navegador, os dados que você já digitou aparecem preenchidos de novo. Depois de concluir, você vê a prévia do documento antes de pagar (R$ 39,90, Pix ou cartão, garantia de 7 dias).\n\n---\nAVISO: este é um modelo de documento gerado automaticamente. O CartasApp não presta assessoria jurídica e não garante aceitação por órgãos públicos, cartórios ou empresas. Revise os dados antes de assinar.\n`;

      htmlBody = `
        <div style="font-family: sans-serif; color: #333; max-width: 600px; margin: 0 auto;">
          <div style="text-align: center; margin-bottom: 20px;">
            <img src="${logoUrl}" alt="CartasApp" style="height: 72px; width: auto;" />
          </div>
          <h2 style="color: #3b82f6; text-align: center; margin-bottom: 16px;">Continue sua autorização: <strong>${docTitlePartial}</strong></h2>
          <p>Olá! Você começou a preencher os dados, mas não concluiu.</p>
          <p>Volte ao formulário para continuar de onde parou — no mesmo aparelho e navegador, os dados já digitados aparecem preenchidos de novo.</p>
          <div style="background: #f3f4f6; padding: 24px; border-radius: 8px; text-align: center; margin: 24px 0;">
            <a href="${formLink}" style="background-color: #14213D; color: white; padding: 16px 32px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 18px; display: inline-block;">
              Continuar preenchendo →
            </a>
          </div>
          <p style="font-size: 14px; color: #666;">Depois de concluir, você vê a prévia do documento antes de pagar (R$ 39,90, Pix ou cartão, garantia de 7 dias).</p>
          <div style="background: #fffbeb; border: 1px solid #fde68a; padding: 14px 16px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 13px; color: #92400e; margin: 0;">
            <strong>⚠️ Aviso importante:</strong> este é um <strong>modelo de documento</strong> gerado automaticamente. O CartasApp não presta assessoria jurídica individual e <strong>não garante que o modelo será aceito</strong> por órgãos públicos, cartórios, empresas ou autoridades. <strong>Revise com atenção todos os dados antes de assinar ou enviar</strong>, e confirme com a instituição responsável se o modelo atende às exigências do seu caso.
            </p>
          </div>
          <hr style="border: 0; border-top: 1px solid #eee; margin: 24px 0;">
          <p style="font-size: 12px; color: #888;">
            Precisa de ajuda? Responda este e-mail.<br>
            Link direto: ${formLink}
          </p>
        </div>
      `;

    } else if (recovery_mode) {
      // ========== EMAIL DE RECUPERAÇÃO DE ABANDONO ==========
      const discountPercent = coupon === 'VOLTA10' ? '10%' : 
                              coupon === 'BEMVINDO15' ? '15%' : 
                              coupon === 'INDICA20' ? '20%' : 'DESCONTO';
      const priceDisplay = final_price ? `R$ ${final_price.toFixed(2).replace('.', ',')}` : 'preço especial';

      const actionLink = checkout_url || `${BASE_URL}/api/mp-checkout`;
      
      // Busca título do documento pelo slug (precisa achar o slug)
      let docTitle = 'Seu Documento';
      // 1. Tenta slug vindo direto do body (cron recovery)
      if (slug) {
        docTitle = friendlyTitle(slug);
      } else {
        // 2. Tenta achar o slug no checkout_intents
        const { data: intent } = await supabase
          .from('checkout_intents')
          .select('slug')
          .eq('order_id', order_id)
          .maybeSingle();
        if (intent?.slug) docTitle = friendlyTitle(intent.slug);
      }

      subject = reminder_mode
        ? `⏰ ÚLTIMA CHANCE — "${docTitle}" — ${discountPercent} OFF expira em 12h`
        : `⏰ Sua prévia de "${docTitle}" expira em 24h — ${discountPercent} OFF`;

      textBody = `Olá!\n\nVocê preencheu os dados para "${docTitle}" mas não finalizou o pagamento.\n\nA prévia expira em 24 horas. Use o cupom ${coupon || 'VOLTA10'} para ${discountPercent} OFF:\n${actionLink}\n\nPreço com desconto: ${priceDisplay}\nPagamento via Mercado Pago (Pix ou cartão, sem criar conta). Após pagar, o documento aparece na tela e chega no seu e-mail em até 1 minuto. Garantia de 7 dias: se não usar, devolvemos 100%.\n\n---\nAVISO: este é um modelo de documento gerado automaticamente. O CartasApp não presta assessoria jurídica e não garante aceitação por órgãos públicos, cartórios ou empresas. Revise os dados antes de assinar.\n`;

      htmlBody = `
        <div style="font-family: sans-serif; color: #333; max-width: 600px; margin: 0 auto;">
          <div style="text-align: center; margin-bottom: 20px;">
            <img src="${logoUrl}" alt="CartasApp" style="height: 72px; width: auto;" />
          </div>

          <div style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 20px; text-align: center; margin-bottom: 24px;">
            <p style="margin: 0 0 8px; font-size: 14px; color: #92400e;"><strong>⏰ Sua prévia expira em 24 horas</strong></p>
            <p style="margin: 0; font-size: 28px; font-weight: bold; color: #92400e;">${discountPercent} OFF com cupom <strong>${coupon || 'VOLTA10'}</strong></p>
          </div>

          <h2 style="color: #3b82f6; text-align: center; margin-bottom: 16px;">Finalize seu documento: <strong>${docTitle}</strong></h2>
          <p>Olá! Você preencheu os dados e viu a prévia, mas o pagamento não foi concluído.</p>
          <p>O documento fica salvo por <strong>24 horas</strong>. Depois disso, você precisará preencher tudo de novo.</p>

          <div style="background: #f3f4f6; padding: 24px; border-radius: 8px; text-align: center; margin: 24px 0;">
            <a href="${actionLink}" style="background-color: #10b981; color: white; padding: 16px 32px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 18px; display: inline-block;">
              💳 Finalizar com ${discountPercent} OFF (${priceDisplay})
            </a>
            <p style="font-size: 12px; color: #888; margin: 10px 0 0;">Cupom <strong>${coupon || 'VOLTA10'}</strong> aplicado automaticamente no link acima.</p>
          </div>

          <div style="background: #fffbeb; border: 1px solid #fde68a; padding: 14px 16px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 13px; color: #92400e; margin: 0;">
            <strong>⚠️ Aviso importante:</strong> este é um <strong>modelo de documento</strong> gerado automaticamente. O CartasApp não presta assessoria jurídica individual e <strong>não garante que o modelo será aceito</strong> por órgãos públicos, cartórios, empresas ou autoridades. <strong>Revise com atenção todos os dados antes de assinar ou enviar</strong>, e confirme com a instituição responsável se o modelo atende às exigências do seu caso.
            </p>
          </div>

          <div style="background: #eff6ff; border: 1px solid #bfdbfe; padding: 14px 16px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 13px; color: #1e40af; margin: 0;">
            <strong>🔒 Ao clicar no botão de pagamento acima</strong>, você confirma que leu e concorda com nossos
            <a href="https://www.cartasapp.com.br/termos" style="color: #2563eb;">Termos de Uso</a>
            e
            <a href="https://www.cartasapp.com.br/privacidade" style="color: #2563eb;">Política de Privacidade</a>.
            Os dados informados serão utilizados exclusivamente para a geração do documento e comunicação sobre seu pedido.
            </p>
          </div>

          <p style="font-size: 14px; color: #666; margin-top: 24px;">
            <strong>Dica:</strong> Após o pagamento, você poderá baixar o documento em PDF diretamente pelo link enviado no e-mail de confirmação.
          </p>
          <p style="font-size: 13px; color: #666; margin-top: 8px;">
            <strong>Pagamento fácil:</strong> pelo Mercado Pago, com Pix ou cartão à vista — não precisa criar conta. O documento aparece na tela e chega no seu e-mail em até 1 minuto. Garantia de 7 dias: se não usar, devolvemos 100%.
          </p>

          <hr style="border: 0; border-top: 1px solid #eee; margin: 24px 0;">
          <p style="font-size: 12px; color: #888;">
            Precisa de ajuda? Responda este e-mail.<br>
            Link direto: ${actionLink}
          </p>
        </div>
      `;

    } else if (pos_venda_seguro_mode) {
      // ========== EMAIL PÓS-VENDA — SEGURO VIAGEM (1h após a compra) ==========
      // Enviado 1x pelo cron-pos-venda-seguro. Nunca menciona afiliado/comissão.
      // O link de download do documento só entra se vier no body (download_link),
      // que o cron só preenche quando acha um link no payload do pedido.
      const docSlugPos = slug || 'autorizacao-viagem-menor';
      const docTitlePos = friendlyTitle(docSlugPos);
      const SEGURO_LINK = 'https://www.seguroviagem.srv.br/?ag=ZcAysP3eqa';
      const downloadBlock = download_link
        ? `
          <div style="background: #f3f4f6; padding: 20px; border-radius: 8px; text-align: center; margin: 20px 0;">
            <a href="${download_link}" style="background-color: #10b981; color: white; padding: 14px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 16px;">
              📄 Baixar meu documento (PDF/DOC)
            </a>
          </div>
        `
        : '';
      const downloadText = download_link ? `\nBaixe seu documento novamente aqui: ${download_link}\n` : '';

      subject = `Obrigado pela compra! ✈️ Já garantiu o seguro viagem?`;

      textBody = `Olá!\n\nObrigado por confiar no CartasApp! Sua "${docTitlePos}" já está pronta — o link para baixar chegou no e-mail de confirmação da compra.${downloadText}\n✈️ VIAGEM MARCADA? Falta só o seguro viagem.\n\nCompare preços e coberturas de várias seguradoras em menos de 1 minuto pela Real Seguro Viagem — inclusive para destinos com exigência de € 30.000, como o Espaço Schengen.\n\n✔ Despesas médicas e hospitalares, bagagem e cancelamento\n✔ Remarcação ilimitada até 24h antes do início da vigência\n✔ Pagamento em até 12x sem juros no cartão, Pix ou boleto\n\nCompare agora: ${SEGURO_LINK}\n\nReal Seguro Viagem · Nota 9,9 no Reclame Aqui (Certificado RA1000)\n\n---\nPrecisa de ajuda? Responda este e-mail.\nO CartasApp cria modelos de documentos e não presta assessoria jurídica individual.\n`;

      htmlBody = `
        <div style="font-family: sans-serif; color: #333; max-width: 600px; margin: 0 auto;">
          <div style="text-align: center; margin-bottom: 20px;">
            <img src="${logoUrl}" alt="CartasApp" style="height: 72px; width: auto;" />
          </div>
          <h2 style="color: #14213D; text-align: center; margin-bottom: 16px;">Obrigado pela compra! ✈️</h2>
          <p>Olá!</p>
          <p>Obrigado por confiar no <strong>CartasApp</strong>. Sua <strong>${docTitlePos}</strong> já está pronta — o link para baixar chegou no e-mail de confirmação da compra.</p>
${downloadBlock}
          <div style="background: #eff6ff; border: 1px solid #bfdbfe; border-left: 4px solid #14213D; padding: 20px; border-radius: 8px; margin: 24px 0;">
            <p style="font-size: 11px; letter-spacing: 1px; font-weight: bold; color: #14213D; margin: 0 0 8px;">CHECKLIST DE EMBARQUE</p>
            <p style="font-size: 17px; font-weight: bold; color: #14213D; margin: 0 0 10px;">Autorização pronta. Já resolveu o seguro viagem?</p>
            <p style="font-size: 14px; color: #1e40af; margin: 0 0 12px;">Compare preços e coberturas de várias seguradoras em menos de 1 minuto pela Real Seguro Viagem — inclusive para destinos com exigência de € 30.000, como o Espaço Schengen.</p>
            <p style="font-size: 14px; color: #1e3a5f; margin: 0 0 6px;">✔ Despesas médicas e hospitalares, bagagem e cancelamento</p>
            <p style="font-size: 14px; color: #1e3a5f; margin: 0 0 6px;">✔ Remarcação ilimitada até 24h antes do início da vigência</p>
            <p style="font-size: 14px; color: #1e3a5f; margin: 0 0 16px;">✔ Pagamento em até 12x sem juros no cartão, Pix ou boleto</p>
            <div style="text-align: center;">
              <a href="${SEGURO_LINK}" style="background-color: #14213D; color: white; padding: 14px 28px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 16px; display: inline-block;">Comparar seguro viagem agora →</a>
            </div>
            <p style="font-size: 12px; color: #888; margin: 12px 0 0; text-align: center;">Real Seguro Viagem · Nota 9,9 no Reclame Aqui (Certificado RA1000)</p>
          </div>
          <hr style="border: 0; border-top: 1px solid #eee; margin: 24px 0;">
          <p style="font-size: 12px; color: #888;">Precisa de ajuda? Responda este e-mail.<br>O CartasApp cria modelos de documentos e não presta assessoria jurídica individual.</p>
        </div>
      `;
    } else {
      // ========== EMAIL TRANSACTIONAL PADRÃO (DOCUMENTO PRONTO) ==========
      // Tenta pegar slug do body (passado pelo webhook/success.html) ou do generations
      let docSlug = slug;
      let nomeComprador = '';
      if (!docSlug) {
        const { data: doc, error } = await supabase
          .from('generations')
          .select('slug, input_json')
          .eq('order_id', order_id)
          .maybeSingle();

        if (error || !doc) {
          console.error('[send-email] Documento não encontrado para order_id:', order_id);
          return { statusCode: 404, body: 'Documento não encontrado' };
        }
        docSlug = doc.slug;
        nomeComprador = (doc.input_json && doc.input_json.nome) ? String(doc.input_json.nome).trim() : '';
      }

      const docTitle = friendlyTitle(docSlug);

      // Seguro viagem (Real, afiliado): só aparece no e-mail de documento pronto
      // quando o documento comprado é de viagem. Link limpo, sem lead_tag.
      const isViagemDoc = (docSlug || '').toLowerCase().includes('viagem');
      const SEGURO_LINK = 'https://www.seguroviagem.srv.br/?ag=ZcAysP3eqa';
      const seguroText = isViagemDoc
        ? `\n✈️ VIAGEM MARCADA? Aproveite e contrate o seguro viagem com um ótimo preço: ${SEGURO_LINK} — cobre despesas médicas, extravio de bagagem e cancelamento. (Link de afiliado: você não paga nada a mais por contratar por aqui, e o CartasApp recebe uma comissão.)\n`
        : '';
      const seguroHtml = isViagemDoc ? `
          <div style="background: #eff6ff; border: 1px solid #bfdbfe; padding: 16px 20px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 14px; color: #1e3a5f; margin: 0 0 8px;"><strong>✈️ Viagem marcada? Aproveite e contrate o seguro viagem</strong></p>
            <p style="font-size: 13px; color: #1e40af; margin: 0 0 12px;">Com um ótimo preço, o seguro viagem cobre despesas médicas, extravio de bagagem e cancelamento — e em vários destinos ele é obrigatório para entrar. Faça uma cotação online e compare as coberturas antes de embarcar.</p>
            <a href="${SEGURO_LINK}" style="background-color: #2563eb; color: white; padding: 12px 20px; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 15px; display: inline-block;">Cotar seguro viagem</a>
            <p style="font-size: 12px; color: #888; margin: 10px 0 0;">Link de afiliado: você não paga nada a mais por contratar por aqui, e o CartasApp recebe uma comissão.</p>
          </div>
      ` : '';
      // Cross-sell Voo Divertido (produto próprio): desconto real de cliente
      // R$ 14,90 compra interna Pix (desconto validado pelo pedido) vs R$ 19,90 público. Só doc de viagem.
      const VOO_LINK = `${BASE_URL}/voo-divertido/?cliente=1&o=${encodeURIComponent(order_id)}&utm_source=cartasapp&utm_medium=email&utm_campaign=voo_crosssell`;
      const vooText = isViagemDoc
        ? `\n🎁 BÔNUS DE CLIENTE: você comprou a autorização, agora tem desconto no Voo Divertido, nosso entretenimento de bordo SEM INTERNET para avião, ônibus ou carro. Jogos para crianças e família inteira, baixa antes e usa no modo avião. De R$ 19,90 por R$ 14,90 neste link: ${VOO_LINK} (1 ano, 2 aparelhos, garantia de 7 dias). Conheça: ${BASE_URL}/voo-divertido/\n`
        : '';
      const vooHtml = isViagemDoc ? `
          <div style="background: #eff6ff; border: 1.5px solid #93c5fd; padding: 16px 20px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 15px; color: #14213d; margin: 0 0 8px;"><strong>🎁 Bônus de cliente: desconto no entretenimento de bordo</strong></p>
            <p style="font-size: 13px; color: #1e40af; margin: 0 0 12px;">Você comprou a autorização, agora tem desconto no <strong>Voo Divertido</strong> — nosso sistema de entretenimento <strong>sem internet</strong> para avião, ônibus ou carro. Jogos para crianças e família inteira: baixa tudo antes de sair e usa no modo avião. De <s>R$ 19,90</s> por <strong>R$ 14,90</strong> neste link (1 ano, 2 aparelhos, garantia de 7 dias).</p>
            <a href="${VOO_LINK}" style="background-color: #14213d; color: white; padding: 12px 20px; text-decoration: none; border-radius: 6px; font-weight: 800; font-size: 15px; display: inline-block;">Quero o Voo Divertido por R$ 14,90 →</a>
            <p style="font-size: 12px; color: #888; margin: 10px 0 0;">Produto do próprio CartasApp · <a href="${BASE_URL}/voo-divertido/">Conhecer antes de comprar</a></p>
          </div>
      ` : '';
      const recoveryLink = `${BASE_URL}/success.html?o=${order_id}&slug=${encodeURIComponent(docSlug)}&utm_source=email&utm_medium=transactional&utm_campaign=document_ready`;
      const reviewLink = `${BASE_URL}/avaliacao.html?order_id=${encodeURIComponent(order_id)}&slug=${encodeURIComponent(docSlug)}&email=${encodeURIComponent(email_to)}&nome=${encodeURIComponent(nomeComprador)}`;

      subject = `Seu documento está pronto: ${docTitle}`;

      textBody = `Olá!\n\nSeu documento "${docTitle}" está pronto.\n\nBaixe agora no link: ${recoveryLink}\n\n✅ DADOS CORRETOS? Baixe o **PDF**, imprima e leve ao cartório para reconhecer firma.\n\n✏️ PRECISA CORRIGIR ALGUM DADO? Baixe o **Word (.doc)**, edite no Word/Google Docs e **imprima direto do Word** (não precisa salvar como PDF). Leve a impressão ao cartório para reconhecer firma.\n\n⚠️ O PDF NÃO vai anexado neste e-mail — clique no link acima para baixar no site.${seguroText}${vooText}\nAVISO IMPORTANTE: este é um modelo de documento gerado automaticamente. O CartasApp não presta assessoria jurídica individual e não garante que o modelo será aceito por órgãos públicos, cartórios, empresas ou autoridades. Revise com atenção se todos os dados estão corretos antes de assinar ou enviar, e confirme com a instituição responsável se o modelo atende às exigências do seu caso.\n`;

      htmlBody = `
        <div style="font-family: sans-serif; color: #333; max-width: 600px; margin: 0 auto;">
          <div style="text-align: center; margin-bottom: 20px;">
            <img src="${logoUrl}" alt="CartasApp" style="height: 72px; width: auto;" />
          </div>
          <h2 style="color: #3b82f6; text-align: center;">Seu documento está pronto! ✅</h2>
          <p>Olá!</p>
          <p>Obrigado por confiar no <strong>CartasApp</strong>. Seu documento <strong>${docTitle}</strong> foi gerado com sucesso.</p>

          <div style="background: #f3f4f6; padding: 20px; border-radius: 8px; text-align: center; margin: 20px 0;">
            <a href="${recoveryLink}" style="background-color: #10b981; color: white; padding: 14px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 16px;">
              📄 Baixar Documento (PDF/DOC)
            </a>
            <p style="font-size: 12px; color: #888; margin: 10px 0 0;">O PDF não vai anexado a este e-mail — clique no botão para baixar no site.</p>
          </div>

          <div style="background: #e0f2fe; border: 1px solid #bae6fd; padding: 16px 20px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 13px; color: #0369a1; margin: 0 0 8px;"><strong>✅ Dados corretos?</strong> Baixe o <strong>PDF</strong>, imprima e leve ao cartório.</p>
            <p style="font-size: 13px; color: #0369a1; margin: 0;"><strong>✏️ Precisa corrigir?</strong> Baixe o <strong>Word (.doc)</strong>, edite e <strong>imprima direto do Word</strong> (não precisa salvar como PDF). Leve ao cartório.</p>
          </div>

          <div style="background: #f0fdf4; border: 1px solid #bbf7d0; padding: 16px 20px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 13px; color: #166534; margin: 0 0 10px 0;"><strong>💬 Ajude outras pessoas:</strong> conte como foi sua experiência.</p>
            <a href="${reviewLink}" style="background-color: #10b981; color: white; padding: 12px 20px; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 15px; display: inline-block; margin-bottom: 6px;">Deixar uma avaliação ⭐</a>
            <p style="font-size: 12px; color: #888; margin: 6px 0 0 0;">Sua avaliação aparece como depoimento real no site. Leva menos de 1 minuto.</p>
          </div>
${seguroHtml}${vooHtml}

          <div style="background: #fffbeb; border: 1px solid #fde68a; padding: 14px 16px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 13px; color: #92400e; margin: 0;">
            <strong>⚠️ Aviso importante:</strong> este é um <strong>modelo de documento</strong> gerado automaticamente a partir dos dados que você informou. O CartasApp não presta assessoria jurídica individual e <strong>não garante que o modelo será aceito</strong> por órgãos públicos, cartórios, empresas ou autoridades. <strong>Revise com atenção todos os dados antes de assinar ou enviar</strong>, e confirme com a instituição responsável (cartório, companhia aérea, Polícia Federal, empresa etc.) se o modelo atende às exigências do seu caso.
            </p>
          </div>

          <div style="background: #eff6ff; border: 1px solid #bfdbfe; padding: 14px 16px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 13px; color: #1e40af; margin: 0;">
            <strong>🔒</strong> Este documento foi gerado com base nos dados que você forneceu no site. Ao realizar o pagamento, você confirmou que leu e concordou com nossos
            <a href="https://www.cartasapp.com.br/termos" style="color: #2563eb;">Termos de Uso</a>
            e
            <a href="https://www.cartasapp.com.br/privacidade" style="color: #2563eb;">Política de Privacidade</a>.
            </p>
          </div>

          <p style="font-size: 14px; color: #666;">
            <strong>Dica Importante:</strong> Se for enviar por correio, recomendamos o uso de AR (Aviso de Recebimento). Se for por e-mail, baixe o PDF pelo botão abaixo.
          </p>

          <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">
          <p style="font-size: 12px; color: #888;">
            Precisa de ajuda? Responda este e-mail.<br>
            Link direto: ${recoveryLink}
          </p>
        </div>
      `;
    }

    // Envia via Nodemailer (Zoho)
    const transporter = nodemailer.createTransport({
      host: process.env.EMAIL_HOST,
      port: 465,
      secure: true,
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS,
      },
    });

    await transporter.sendMail({
      from: `"CartasApp" <${process.env.EMAIL_USER}>`,
      to: email_to,
      subject,
      text: textBody,
      html: htmlBody
    });

    console.log(`[send-email] ✅ Enviado para ${email_to} (${pos_venda_seguro_mode ? 'pós-venda seguro' : recovery_mode ? 'recuperação' : 'transacional'})`);
    return { statusCode: 200, body: JSON.stringify({ message: 'Email enviado!' }) };

  } catch (e) {
    console.error('[send-email] Erro CRÍTICO:', e.message);
    return { statusCode: 500, body: JSON.stringify({ error: e.message }) };
  }
};


// --- Vercel compatibility wrapper ---
{
  const _netlifyHandler = module.exports && module.exports.handler;
  if (typeof _netlifyHandler === 'function') {
    const _wrapped = require('./_adapter')(_netlifyHandler);
    _wrapped.handler = _netlifyHandler;
    module.exports = _wrapped;
  }
}
