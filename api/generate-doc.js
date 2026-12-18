const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const { JSDOM } = require('jsdom');
const DOMPurify = require('dompurify')(new JSDOM('').window);
const { GoogleGenerativeAI } = require('@google/generative-ai');

console.log('[generate-doc] FUNCAO CARREGADA as ' + new Date().toISOString());

// --- CONFIGURACOES ---
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const genAI = process.env.GEMINI_API_KEY ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY) : null;
const GEMINI_MODELS = (process.env.GEMINI_MODELS || 'gemini-2.5-flash-lite,gemini-flash-lite-latest,gemini-flash-latest,gemini-2.5-flash')
    .split(',').map(s => s.trim()).filter(Boolean);
// --- RATE LIMIT DA PRÉVIA GRATUITA (dez/2026) ---
// A prévia (preview=true) é gratuita e chama o Gemini (multa e cartas de
// consumo). O cooldown de 30s existe só no navegador (localStorage) e é
// burlável por chamada direta ao endpoint.
// O contador fica no Supabase (tabela public.preview_rate_limit_hits,
// migração netlify/functions/migrations/002_create_preview_rate_limit_hits.sql)
// porque o contador em memória do PR #33 era por instância serverless e
// nunca acumulava — 21 chamadas diretas seguidas não dispararam nenhum 429.
// Só vale para a prévia: a geração final (webhook/success) e o modo
// admin não entram aqui.
// Se o Supabase falhar, falha ABERTO (log + permite): o limite é
// anti-abuso, e a prévia nunca pode quebrar por causa dele.
const PREVIEW_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 min
const PREVIEW_RATE_LIMIT_MAX = 5; // 5 prévias/min/IP
const PREVIEW_RATE_LIMIT_TABLE = 'preview_rate_limit_hits';

function getClientIp(event) {
    const h = (event && event.headers) || {};
    const forwarded = (h['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
    if (h['x-nf-client-connection-ip']) return h['x-nf-client-connection-ip'];
    if (h['x-real-ip']) return h['x-real-ip'];
    return 'unknown';
}

async function checkPreviewRateLimit(ip) {
    try {
        const windowStart = new Date(Date.now() - PREVIEW_RATE_LIMIT_WINDOW_MS).toISOString();
        const { count, error } = await supabase
            .from(PREVIEW_RATE_LIMIT_TABLE)
            .select('id', { count: 'exact', head: true })
            .eq('ip', ip)
            .gt('created_at', windowStart);
        if (error) throw error;
        if ((count || 0) >= PREVIEW_RATE_LIMIT_MAX) return false;
        const { error: insertError } = await supabase
            .from(PREVIEW_RATE_LIMIT_TABLE)
            .insert({ ip });
        if (insertError) throw insertError;
        // Limpeza oportunista (fire-and-forget): apaga registros com mais de 1h.
        supabase
            .from(PREVIEW_RATE_LIMIT_TABLE)
            .delete()
            .lt('created_at', new Date(Date.now() - 60 * 60 * 1000).toISOString())
            .then(() => {})
            .catch(() => {});
        return true;
    } catch (e) {
        console.error('[generate-doc] rate limit (Supabase) falhou — permitindo (fail-open):', e && e.message);
        return true;
    }
}


// --- IA: GERAÇÃO DO PARÁGRAFO DE ARGUMENTAÇÃO (com fallback rápido) ---
function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function gerarTextoIA(systemPrompt, userPrompt, fallback) {
    if (!genAI) return { text: fallback, ok: false };
    const inicio = Date.now();
    const deadline = inicio + 3000; // 3s timeout total (era 6s)
    for (const modelName of GEMINI_MODELS) {
        const remaining = deadline - Date.now();
        if (remaining < 500) break;
        try {
            // Temperatura baixa (dez/2026): o parágrafo de fatos deve variar o
            // mínimo possível entre a prévia e o documento final. Sem ela, o
            // padrão do modelo (1.0) faz cada geração sair com uma redação
            // diferente — a prévia e o documento pago divergiam.
            const model = genAI.getGenerativeModel({ model: modelName, generationConfig: { temperature: 0.2 } });
            const resp = await withTimeout(model.generateContent([systemPrompt, userPrompt].join('\n\n')), remaining);
            const text = (await resp.response.text() || '').trim();
            if (text) {
                console.log(`Gemini (${modelName}) OK em ${Date.now() - inicio}ms`);
                return { text, ok: true };
            }
        } catch (e) {
            console.error(`Gemini (${modelName}) falhou em ${Date.now() - inicio}ms:`, e.message);
        }
    }
    return { text: fallback, ok: false };
}

// --- HELPERS ---
function getTodaySimple() {
    const date = new Date();
    return date.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Sao_Paulo' });
}

function getTodayFormatted() {
    const date = new Date();
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const year = date.getFullYear();
    return `${day}/${month}/${year}`;
}

function sanitize(str) {
    if (!str || typeof str !== 'string') return str;
    return DOMPurify.sanitize(str, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] }).trim();
}

function sanitizePayload(obj) {
    if (typeof obj !== 'object' || obj === null) return obj;
    for (const key in obj) {
        const value = obj[key];
        if (typeof value === 'string') obj[key] = sanitize(value);
    }
    return obj;
}

function formatarDocumento(cpf, doc) {
    let partes = [];
    if (cpf && cpf.trim() !== '') {
        partes.push(`CPF nº ${cpf}`);
    }
    if (doc && doc.trim() !== '') {
        partes.push(`documento de identificação nº ${doc}`);
    }

    if (partes.length === 0) return `portador(a) do documento nº ____________________`;
    if (partes.length === 1) return `portador(a) do ${partes[0]}`;
    return `portador(a) do ${partes[0]} e do ${partes[1]}`;
}

// --- MOTORES DE GERAÇÃO DE TEXTO (TEMPLATES) ---

// Formata CPF/CNPJ com máscara (compartilhada entre template e assinatura)
function formatarDoc(doc) {
    if (!doc || doc.trim() === '') return '';
    const limpo = doc.replace(/\D/g, '');
    if (limpo.length === 11) {
        return limpo.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
    } else if (limpo.length === 14) {
        return limpo.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
    }
    return doc;
}

// Formata valor monetário para "R$ 1.500,00" (aceita "1500", "1500.50", "R$ 1.500,00")
function formatarValorBR(valor) {
    if (!valor) return 'R$ 0,00';
    let limpo = String(valor).replace(/[^\d.,-]/g, '');
    const temVirgula = limpo.includes(',');
    const temPonto = limpo.includes('.');
    if (temVirgula) {
        limpo = limpo.replace(/\./g, '').replace(',', '.');
    } else if (temPonto) {
        const partes = limpo.split('.');
        if (partes.length > 2 || (partes.length === 2 && partes[1].length === 3)) {
            limpo = limpo.replace(/\./g, '');
        }
    }
    const num = parseFloat(limpo);
    if (isNaN(num)) return 'R$ 0,00';
    return 'R$ ' + num.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Formata data "2026-12-10" (ou "10/12/2026") para "10/12/2026"
function formatarDataBR(dataStr) {
    if (!dataStr) return '';
    const v = String(dataStr).trim();
    if (v.includes('/')) return v;
    const partes = v.split('-');
    if (partes.length === 3) {
        return `${partes[2]}/${partes[1]}/${partes[0]}`;
    }
    return v;
}

// Formata data "2026-12-10" (ou "10/12/2026") para "10 de dezembro de 2026"
// (data por extenso, usada no fechamento/assinatura do recibo — igual à viagem).
// Manipulação só de texto, sem Date, para não cair em fuso horário.
function formatarDataExtenso(dataStr) {
    if (!dataStr) return '';
    const v = String(dataStr).trim();
    let dia, mes, ano;
    if (v.includes('/')) {
        const partes = v.split('/');
        if (partes.length === 3) { dia = partes[0]; mes = partes[1]; ano = partes[2]; }
    } else {
        const partes = v.split('-');
        if (partes.length === 3) { ano = partes[0]; mes = partes[1]; dia = partes[2]; }
    }
    if (!dia || !mes || !ano) return '';
    const meses = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
    const m = parseInt(mes, 10);
    const d = parseInt(dia, 10);
    const a = parseInt(ano, 10);
    if (!m || m < 1 || m > 12 || !d || d < 1 || d > 31 || !a) return '';
    return `${d} de ${meses[m - 1]} de ${a}`;
}

function gerarNotificacaoExtrajudicial(p) {

    // Formatação de valor monetário (aceita "R$ 1.000,00", "1000", "1000,50", "1000.50", "1.000")
    function formatarValor(valor) {
        if (!valor) return '0,00';
        let limpo = valor.toString().replace(/[^\d.,-]/g, '');
        const temVirgula = limpo.includes(',');
        const temPonto = limpo.includes('.');
        if (temVirgula) {
            // BR: vírgula é decimal; pontos (se houver) são milhar → "1.000,00" vira "1000.00"
            limpo = limpo.replace(/\./g, '').replace(',', '.');
        } else if (temPonto) {
            // Só ponto: "1.000"/"1.000.000" = milhar; "1000.50" = decimal
            const partes = limpo.split('.');
            if (partes.length > 2 || (partes.length === 2 && partes[1].length === 3)) {
                limpo = limpo.replace(/\./g, '');
            }
        }
        const num = parseFloat(limpo);
        if (isNaN(num)) return '0,00';
        return num.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    // Formatação de data para DD/MM/AAAA
    function formatarDataDDMMYYYY(dataStr) {
        if (!dataStr) return '___/___/_____';
        try {
            const partes = dataStr.split('-');
            const data = new Date(partes[0], partes[1] - 1, partes[2]);
            const dia = String(data.getDate()).padStart(2, '0');
            const mes = String(data.getMonth() + 1).padStart(2, '0');
            const ano = data.getFullYear();
            return `${dia}/${mes}/${ano}`;
        } catch (e) {
            return '___/___/_____';
        }
    }

    // Converte prazo bruto para texto legível
    function formatarPrazo(prazo) {
        if (!prazo) return '____________________';
        if (prazo === '5d') return '5 dias úteis';
        if (prazo === '48h') return '48 horas';
        if (prazo === '24h') return '24 horas';
        return prazo; // fallback
    }

    const nomeCredor = p.nome_credor || '____________________';
    const documentoCredor = formatarDoc(p.documento_credor);
    const chavePix = p.chave_pix || '____________________';
    const cidadeCredor = p.cidade_credor || '____________________';
    const nomeDevedor = p.nome_devedor || '____________________';
    const documentoDevedor = formatarDoc(p.documento_devedor);
    const tipoDivida = p.tipo_divida || '____________________';
    const descricaoDivida = p.descricao_divida || '____________________';
    const valorDivida = formatarValor(p.valor_divida);
    const dataVencimento = formatarDataDDMMYYYY(p.data_vencimento);
    const prazoQuitacao = formatarPrazo(p.prazo_quitacao);
    const dataAtualDDMMYYYY = getTodayFormatted();

    return {
        saudacao: "NOTIFICAÇÃO EXTRAJUDICIAL PARA CONSTITUIÇÃO EM MORA",
        corpo_paragrafos: [
            `Conforme Artigos 389, 395 e 406 do Código Civil Brasileiro`,
            `Pelo presente instrumento, <strong>${nomeCredor}</strong>${documentoCredor ? ', inscrito(a) sob o CPF/CNPJ nº ' + documentoCredor : ''}, com domicílio na cidade de <strong>${cidadeCredor}</strong>, vem, respeitosamente, <strong>NOTIFICAR EXTRAJUDICIALMENTE</strong> <strong>${nomeDevedor}</strong>${documentoDevedor ? ', inscrito(a) sob o CPF/CNPJ nº ' + documentoDevedor : ''}, a respeito da dívida pendente referente a: <em>${descricaoDivida}</em>.`,
            `O valor da dívida é de <strong>R$ ${valorDivida}</strong>, com vencimento originário em <strong>${dataVencimento}</strong>. Concede-se o prazo de <strong>${prazoQuitacao}</strong> para quitação integral do débito, contado a partir do efetivo recebimento desta notificação.`,
            `Para quitação, o devedor poderá realizar o pagamento via <strong>Transferência Pix</strong> utilizando a chave: <strong>${chavePix}</strong>. O descumprimento do prazo estipulado ensejará a imediata adoção de todas as medidas legais cabíveis, incluindo: protesto da dívida em Cartório de Títulos e Documentos, inscrição do débito nos órgãos de proteção ao crédito (SPC/Serasa) e ajuizamento de Ação de Cobrança perante o Juizado Especial Cível.`,
            `Fundamentação legal: a presente notificação tem fulcro nos <strong>Artigos 389, 395 e 406 do Código Civil Brasileiro (Lei nº 10.406/2002)</strong>, que estabelecem que o inadimplemento da obrigação constitui o devedor em mora, respondendo este por perdas e danos, juros moratórios e correção monetária.`
        ]
    };
}

// Rotula o meio de pagamento selecionado no formulário (opcional)
function rotuloMeioPagamento(v) {
    const mapa = { pix: 'Pix', transferencia: 'transferência bancária', dinheiro: 'dinheiro em espécie', boleto: 'boleto bancário', cartao: 'cartão', outro: 'outro meio de pagamento' };
    return mapa[String(v || '').trim().toLowerCase()] || '';
}

// Converte valor monetário para extenso em PT-BR ("R$ 1.500,00" -> "um mil e quinhentos reais")
function valorPorExtenso(valor) {
    const unidades = ['zero', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
    const dezenas = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
    const centenas = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos'];
    function ate999(n) {
        if (n === 0) return '';
        if (n === 100) return 'cem';
        const c = Math.floor(n / 100), r = n % 100;
        let s = c ? centenas[c] : '';
        if (r) {
            if (r < 20) s += (s ? ' e ' : '') + unidades[r];
            else {
                const d = Math.floor(r / 10), u = r % 10;
                s += (s ? ' e ' : '') + dezenas[d];
                if (u) s += ' e ' + unidades[u];
            }
        }
        return s;
    }
    let limpo = String(valor == null ? '' : valor).replace(/[^\d.,-]/g, '');
    if (!limpo) return 'zero reais';
    if (limpo.includes(',')) limpo = limpo.replace(/\./g, '').replace(',', '.');
    else {
        const partes = limpo.split('.');
        if (partes.length > 2 || (partes.length === 2 && partes[1].length === 3)) limpo = limpo.replace(/\./g, '');
    }
    let num = parseFloat(limpo);
    if (isNaN(num) || num < 0 || num >= 1e12) return 'zero reais';
    num = Math.round(num * 100) / 100;
    const reais = Math.floor(num);
    const cents = Math.round((num - reais) * 100);
    const grupos = [];
    const bilhoes = Math.floor(reais / 1e9);
    const milhoes = Math.floor((reais % 1e9) / 1e6);
    const milhares = Math.floor((reais % 1e6) / 1e3);
    const resto = reais % 1e3;
    if (bilhoes) grupos.push(bilhoes === 1 ? 'um bilhão' : ate999(bilhoes) + ' bilhões');
    if (milhoes) grupos.push(milhoes === 1 ? 'um milhão' : ate999(milhoes) + ' milhões');
    if (milhares) grupos.push(milhares === 1 ? 'mil' : ate999(milhares) + ' mil');
    if (resto || grupos.length === 0) grupos.push(ate999(resto) || 'zero');
    let ext = grupos.join(' e ');
    ext += reais === 1 ? ' real' : ' reais';
    if (cents) ext += ' e ' + (cents === 1 ? 'um centavo' : ate999(cents) + ' centavos');
    return ext;
}

function gerarRecibo(p) {
    const tipo = p.tipo_recibo || 'pagamento';
    const recebedor = p.recebedor_nome || '____________________';
    const docRecebedor = formatarDoc(p.recebedor_doc);
    const pagador = p.pagador_nome || '____________________';
    const docPagador = formatarDoc(p.pagador_doc);
    const valor = formatarValorBR(p.valor);
    const extenso = valorPorExtenso(p.valor);
    const dataPagamento = formatarDataBR(p.data_pagamento);
    const referente = (p.referente || '').trim();
    const meio = rotuloMeioPagamento(p.meio_pagamento);
    const quitacao = String(p.quitacao || '').trim().toLowerCase();

    let paragrafoReferente;
    if (tipo === 'aluguel') {
        const imovel = p.imovel_endereco || '____________________';
        const mes = p.mes_referencia || '____________________';
        paragrafoReferente = `referente ao aluguel do imóvel situado em <strong>${imovel}</strong>, relativo ao mês de <strong>${mes}</strong>.`;
    } else if (tipo === 'prestacao-servicos') {
        const servico = p.servico_descricao || '____________________';
        const periodo = p.periodo_servico || '____________________';
        paragrafoReferente = `referente à prestação de serviços de <strong>${servico}</strong>, no período de <strong>${periodo}</strong>.`;
    } else {
        paragrafoReferente = referente ? `referente a <strong>${referente}</strong>.` : 'referente ao pagamento descrito abaixo.';
    }

    const paragrafos = [
        `Eu, <strong>${recebedor}</strong>${docRecebedor ? ', inscrito(a) sob o CPF/CNPJ nº ' + docRecebedor : ''}, recebi de <strong>${pagador}</strong>${docPagador ? ', inscrito(a) sob o CPF/CNPJ nº ' + docPagador : ''}, a importância de <strong>${valor}</strong> (${extenso}), ${paragrafoReferente}`,
    ];
    if (tipo === 'aluguel') {
        const cond = p.valor_condominio ? formatarValorBR(p.valor_condominio) : '';
        const outros = p.valor_outros_encargos ? formatarValorBR(p.valor_outros_encargos) : '';
        const partes = [];
        if (cond && cond !== 'R$ 0,00') partes.push(`condomínio: ${cond}`);
        if (outros && outros !== 'R$ 0,00') partes.push(`outros encargos: ${outros}`);
        if (partes.length) {
            paragrafos.push(`Deste total, discriminam-se as seguintes parcelas, na forma do art. 22, VI, da Lei nº 8.245/1991: ${partes.join('; ')}.`);
        }
    }
    if (dataPagamento) {
        paragrafos.push(`Pagamento efetuado em <strong>${dataPagamento}</strong>${meio ? ' por meio de ' + meio : ''}.`);
    } else if (meio) {
        paragrafos.push(`Pagamento efetuado por meio de ${meio}.`);
    }
    let quitacaoTexto;
    if (tipo === 'prestacao-servicos') {
        if (quitacao === 'parcial') quitacaoTexto = 'Dou quitação parcial, exclusivamente quanto à importância acima especificada, referente aos serviços e ao período acima descritos.';
        else if (quitacao === 'integral') quitacaoTexto = 'Dou quitação integral quanto aos serviços prestados no período acima descrito e à importância acima especificada.';
        else quitacaoTexto = 'Dou quitação quanto aos serviços prestados no período acima descrito e à importância acima especificada.';
    } else {
        if (quitacao === 'parcial') quitacaoTexto = 'Dou quitação parcial, exclusivamente quanto à importância acima especificada.';
        else if (quitacao === 'integral') quitacaoTexto = 'Dou quitação integral quanto à importância acima especificada.';
        else quitacaoTexto = 'Dou quitação quanto à importância acima especificada.';
    }
    if (tipo === 'aluguel') {
        quitacaoTexto += ' Ressalvam-se eventuais débitos de competências anteriores não incluídos neste recibo.';
    }
    paragrafos.push(quitacaoTexto);
    paragrafos.push('E, por ser verdade, firmo o presente recibo, para que produza os seus efeitos legais.');
    return { saudacao: 'RECIBO', corpo_paragrafos: paragrafos };
}

function gerarProcuracao(p) {
    const outorgante = p.outorgante_nome || '____________________';
    const docOutorgante = formatarDoc(p.outorgante_doc);
    const outorgado = p.outorgado_nome || '____________________';
    const docOutorgado = formatarDoc(p.outorgado_doc);
    const finalidade = p.finalidade || '____________________';
    const poderes = (p.poderes || '').trim();

    function qualificacao(doc, rg, endereco) {
        let s = doc ? ', inscrito(a) sob o CPF/CNPJ nº ' + doc : '';
        const rgTxt = String(rg || '').trim();
        const endTxt = String(endereco || '').trim();
        if (rgTxt) s += `, portador(a) do RG nº ${rgTxt}`;
        if (endTxt) s += `, residente e domiciliado(a) em ${endTxt}`;
        return s;
    }

    const paragrafos = [
        `Pelo presente instrumento particular de procuração, <strong>${outorgante}</strong>${qualificacao(docOutorgante, p.outorgante_rg, p.outorgante_endereco)}, doravante denominado(a) <strong>OUTORGANTE</strong>, nomeia e constitui como seu bastante procurador(a) <strong>${outorgado}</strong>${qualificacao(docOutorgado, p.outorgado_rg, p.outorgado_endereco)}, doravante denominado(a) <strong>OUTORGADO(A)</strong>.`,
        `A presente procuração é outorgada com a finalidade de: <strong>${finalidade}</strong>.`,
    ];
    if (poderes) {
        paragrafos.push(`Para tanto, confere ao(à) OUTORGADO(A) os seguintes poderes: ${poderes}.`);
    } else {
        paragrafos.push('Para tanto, confere ao(à) OUTORGADO(A) os poderes necessários para representar o(a) OUTORGANTE perante o órgão ou entidade competente, podendo assinar documentos, requerer, prestar declarações e praticar todos os atos necessários ao cumprimento desta finalidade.');
    }
    const subst = String(p.substabelecimento || '').trim().toLowerCase();
    if (subst === 'vedado') {
        paragrafos.push('É vedado o substabelecimento dos poderes ora conferidos.');
    } else if (subst === 'com-reserva') {
        paragrafos.push('É permitido o substabelecimento dos poderes ora conferidos, com reserva de iguais poderes.');
    } else if (subst === 'sem-reserva') {
        paragrafos.push('É permitido o substabelecimento dos poderes ora conferidos, sem reserva de poderes.');
    }
    const finLower = String(p.finalidade || '').toLowerCase();
    const ehINSS = finLower.includes('inss');
    const ehRecebimento = /receb(er|imento)|pagamento de benef/i.test(finLower);
    if (ehINSS && !ehRecebimento) {
        paragrafos.push('A presente procuração é válida até a conclusão do procedimento administrativo a que se destina, podendo ser revogada a qualquer tempo mediante comunicação expressa do(a) OUTORGANTE (IN PRES/INSS nº 128/2022, art. 544, IV).');
    } else if (ehINSS) {
        paragrafos.push('A presente procuração tem prazo de validade de 1 (um) ano, contado da data de sua assinatura, podendo ser renovada, salvo revogação expressa do(a) OUTORGANTE (Lei nº 8.213/91, art. 109).');
    } else {
        paragrafos.push('A presente procuração tem prazo de validade de 1 (um) ano, contado da data de sua assinatura, salvo revogação expressa do(a) OUTORGANTE.');
    }
    if (ehINSS) {
        paragrafos.push('TERMO DE RESPONSABILIDADE DO PROCURADOR (IN PRES/INSS nº 128/2022, Anexo XXII): Pelo presente Termo de Responsabilidade, comprometo-me a comunicar ao INSS qualquer evento que possa anular a presente procuração, no prazo de 30 (trinta) dias, a contar da data em que o evento ocorra. Os eventos a comunicar são: óbito do titular/dependente do benefício ou cessação da representação legal. Estou ciente de que o descumprimento do compromisso ora assumido, além da obrigação à devolução de importâncias recebidas indevidamente, quando for o caso, estarei sujeito às penalidades previstas nos artigos 171 e 299 do Código Penal.');
        paragrafos.push(`__________________________________________________\n${outorgado}${docOutorgado ? '\nCPF/CNPJ: ' + docOutorgado : ''}\n(Outorgado / Procurador)`);
    }
    return { saudacao: 'PROCURAÇÃO SIMPLES', corpo_paragrafos: paragrafos };
}

function gerarDistrato(p) {
    const tipo = p.tipo_distrato || 'prestacao-servicos';
    const parteA = p.parte_a_nome || '____________________';
    const docA = formatarDoc(p.parte_a_doc);
    const parteB = p.parte_b_nome || '____________________';
    const docB = formatarDoc(p.parte_b_doc);
    const contrato = p.contrato_descricao || '____________________';
    const dataContrato = formatarDataBR(p.contrato_data);
    const motivo = (p.motivo || '').trim();

    const rotuloA = tipo === 'aluguel' ? 'LOCADOR(A)' : 'CONTRATANTE';
    const rotuloB = tipo === 'aluguel' ? 'LOCATÁRIO(A)' : 'CONTRATADO(A)';
    const tipoTexto = tipo === 'aluguel' ? 'contrato de locação (aluguel)' : 'contrato de prestação de serviços';

    const paragrafos = [
        `Pelo presente instrumento particular de distrato, as partes abaixo qualificadas, de comum acordo, resolvem encerrar (distratar) o ${tipoTexto} a seguir descrito, na forma do art. 472 do Código Civil.`,
        `<strong>${parteA}</strong>${docA ? ', inscrito(a) sob o CPF/CNPJ nº ' + docA : ''}, doravante denominado(a) <strong>${rotuloA}</strong>, e <strong>${parteB}</strong>${docB ? ', inscrito(a) sob o CPF/CNPJ nº ' + docB : ''}, doravante denominado(a) <strong>${rotuloB}</strong>.`,
        `O contrato ora distratado refere-se a: <strong>${contrato}</strong>${dataContrato ? ', firmado em ' + dataContrato : ''}.`,
    ];
    if (motivo) {
        paragrafos.push(`O presente distrato se dá pelo seguinte motivo: ${motivo}.`);
    }
    const valorAcerto = p.valor_acerto ? formatarValorBR(p.valor_acerto) : '';
    const temAcerto = valorAcerto && valorAcerto !== 'R$ 0,00';
    if (temAcerto) {
        const tipoAcerto = p.acerto_tipo || 'outro';
        const rotuloAcerto = tipoAcerto === 'multa-rescisoria' ? 'multa rescisória' : (tipoAcerto === 'devolucao' ? 'devolução de valores' : 'acerto de contas');
        const pagador = p.acerto_pagador === 'parte-b' ? parteB : parteA;
        const dataAcerto = formatarDataBR(p.acerto_data);
        const meioAcerto = rotuloMeioPagamento(p.acerto_meio);
        paragrafos.push(`Como ${rotuloAcerto}, <strong>${pagador}</strong> pagará à outra parte o valor de <strong>${valorAcerto}</strong>${dataAcerto ? ' até ' + dataAcerto : ''}${meioAcerto ? ', por meio de ' + meioAcerto : ''}.`);
    }
    if (tipo === 'aluguel') {
        const dataChaves = formatarDataBR(p.data_chaves);
        paragrafos.push(`A entrega das chaves e a vistoria de saída do imóvel${dataChaves ? ' serão realizadas em ' + dataChaves : ' serão realizadas na data da desocupação'}, permanecendo ressalvados os encargos proporcionais até a data da entrega e eventuais reparos apurados na vistoria. Quanto à garantia locatícia, se houver, sua destinação segue o disposto no contrato original, com a exoneração do fiador, se houver, a partir da entrega das chaves.`);
    }
    if (temAcerto) {
        paragrafos.push('Condicionada à efetiva compensação do pagamento previsto acima, as partes declaram que nada mais têm a reclamar uma da outra quanto ao contrato ora distratado, dando-se mútua e plena quitação quanto às obrigações civis e comerciais dele decorrentes, que se considera extinto a partir da assinatura deste instrumento.');
    } else if (tipo === 'aluguel') {
        paragrafos.push('As partes declaram, ainda, que nada mais têm a reclamar uma da outra quanto aos aluguéis e à multa rescisória do contrato ora distratado, ressalvados os encargos proporcionais e eventuais reparos apurados na vistoria de saída, que se considera extinto a partir da assinatura deste instrumento.');
    } else {
        paragrafos.push('As partes declaram, ainda, que nada mais têm a reclamar uma da outra, seja a que título for, dando-se mútua e plena quitação quanto às obrigações civis e comerciais decorrentes do contrato ora distratado, que se considera extinto a partir da assinatura deste instrumento.');
    }
    return { saudacao: 'DISTRATO DE CONTRATO', corpo_paragrafos: paragrafos };
}


function gerarLocacao(p) {
    // Contrato de locação residencial — Lei nº 8.245/1991 (Lei do Inquilinato).
    // Modelo conservador: só cláusulas previstas na lei; sem promessa de
    // validade absoluta. A data de término é calculada (início + prazo).
    const locador = p.locador_nome || '____________________';
    const docLocador = formatarDoc(p.locador_doc);
    const locatario = p.locatario_nome || '____________________';
    const docLocatario = formatarDoc(p.locatario_doc);
    const qual = (nome, doc, rg, ec, prof) => {
        let q = `<strong>${nome}</strong>`;
        if (ec) q += `, ${ec}`;
        if (prof) q += `, ${prof}`;
        if (doc) q += `, inscrito(a) sob o CPF/CNPJ nº ${doc}`;
        if (rg) q += `, RG nº ${rg}`;
        return q;
    };
    const qLocador = qual(locador, docLocador, p.locador_rg, p.locador_estado_civil, p.locador_profissao);
    const qLocatario = qual(locatario, docLocatario, p.locatario_rg, p.locatario_estado_civil, p.locatario_profissao);
    const enderecoLocador = p.locador_endereco || '____________________';
    const enderecoLocatario = p.locatario_endereco || '____________________';
    const imovel = p.imovel_endereco || '____________________';
    const tipoImovel = (p.imovel_tipo || '').trim();
    const descImovel = (p.imovel_descricao || '').trim();
    const prazo = parseInt(p.prazo_meses, 10) || 30;
    const dataInicio = formatarDataBR(p.data_inicio) || '___/___/____';
    const dataTermino = somarMeses(p.data_inicio, prazo) || '___/___/____';
    const valor = formatarValorBR(p.valor_aluguel);
    const extenso = valorPorExtenso(p.valor_aluguel);
    const dia = parseInt(p.dia_vencimento, 10) || 10;
    const meio = p.meio_pagamento === 'deposito' ? 'depósito bancário' : rotuloMeioPagamento(p.meio_pagamento);
    const indice = (p.indice_reajuste || 'IPCA').toUpperCase();
    const multaMora = (p.multa_mora || '2').toString().replace('.', ',');
    const jurosMora = (p.juros_mora || '1').toString().replace('.', ',');
    const multaResc = (p.multa_rescisoria || '3').toString().replace('.', ',');

    const garantia = (p.garantia || 'sem-garantia').toLowerCase();
    let clausulaGarantia = '';
    if (garantia === 'caucao') {
        const valorCaucao = formatarValorBR(p.caucao_valor);
        clausulaGarantia = `Como garantia locatícia, o(a) LOCATÁRIO(A) deposita a quantia de ${valorCaucao}, a título de caução, em caderneta de poupança, na forma do art. 38 da Lei nº 8.245/1991, a ser devolvida ao fim da locação, com os rendimentos, após a verificação da quitação de todos os aluguéis e encargos.`;
    } else if (garantia === 'fiador') {
        const fiador = p.fiador_nome || '____________________';
        const docFiador = formatarDoc(p.fiador_doc);
        const ecFiador = p.fiador_estado_civil || '';
        const endFiador = p.fiador_endereco || '____________________';
        clausulaGarantia = `Como garantia locatícia, <strong>${fiador}</strong>${ecFiador ? ', ' + ecFiador : ''}${docFiador ? ', inscrito(a) sob o CPF nº ' + docFiador : ''}, residente e domiciliado(a) em ${endFiador}, assume a condição de FIADOR(A) e principal pagador(a), renunciando expressamente ao benefício de ordem (art. 828, I, do Código Civil), responsabilizando-se solidariamente por todas as obrigações deste contrato, inclusive aluguéis, encargos e multa rescisória, até a efetiva entrega das chaves.`;
    } else if (garantia === 'seguro-fianca') {
        clausulaGarantia = `Como garantia locatícia, o(a) LOCATÁRIO(A) contratará seguro-fiança, cuja apólice deverá ser apresentada ao(à) LOCADOR(A) antes da entrega das chaves e mantida vigente durante toda a locação.`;
    } else if (garantia === 'titulo-capitalizacao') {
        clausulaGarantia = `Como garantia locatícia, o(a) LOCATÁRIO(A) apresentará título de capitalização, a ser mantido vigente durante toda a locação.`;
    } else {
        clausulaGarantia = `As partes acordam que a presente locação não conta com garantia locatícia.`;
    }

    const paragrafos = [
        `Pelo presente instrumento particular de contrato de locação residencial, regido pela Lei nº 8.245/1991 (Lei do Inquilinato) e, subsidiariamente, pelo Código Civil, as partes abaixo qualificadas celebram o presente contrato, mediante as cláusulas e condições seguintes.`,
        `${qLocador}, residente e domiciliado(a) em ${enderecoLocador}, doravante denominado(a) <strong>LOCADOR(A)</strong>, e ${qLocatario}, residente e domiciliado(a) em ${enderecoLocatario}, doravante denominado(a) <strong>LOCATÁRIO(A)</strong>.`,
        `<strong>CLÁUSULA 1ª — DO OBJETO:</strong> O objeto deste contrato é a locação do imóvel residencial situado em ${imovel}${tipoImovel ? ', ' + tipoImovel : ''}${descImovel ? ' (' + descImovel + ')' : ''}, destinado exclusivamente à moradia do(a) LOCATÁRIO(A) e de sua família.`,
        `<strong>CLÁUSULA 2ª — DO PRAZO:</strong> O prazo da locação é de ${prazo} meses, com início em ${dataInicio} e término em ${dataTermino}, independentemente de aviso ou notificação. Findo o prazo, a locação prorroga-se por prazo indeterminado, salvo manifestação em contrário de qualquer das partes, na forma da Lei nº 8.245/1991.`,
        `<strong>CLÁUSULA 3ª — DO ALUGUEL:</strong> O aluguel mensal é de ${valor} (${extenso}), a ser pago até o dia ${dia} de cada mês${meio ? ', por meio de ' + meio : ''}.`,
        `<strong>CLÁUSULA 4ª — DO REAJUSTE:</strong> O valor do aluguel será reajustado anualmente, na data de aniversário do contrato, pela variação acumulada do ${indice} no período.`,
        `<strong>CLÁUSULA 5ª — DOS ENCARGOS:</strong> Além do aluguel, o(a) LOCATÁRIO(A) pagará o IPTU, as taxas condominiais e demais tributos e encargos incidentes sobre o imóvel, salvo disposição diversa neste contrato.`,
        `<strong>CLÁUSULA 6ª — DA GARANTIA:</strong> ${clausulaGarantia}`,
        `<strong>CLÁUSULA 7ª — DAS OBRIGAÇÕES DO(A) LOCATÁRIO(A):</strong> O(a) LOCATÁRIO(A) obriga-se a: (a) pagar pontualmente o aluguel e os encargos; (b) conservar o imóvel e devolvê-lo no estado em que o recebeu, salvo as deteriorações decorrentes do uso normal (art. 23, III, da Lei nº 8.245/1991); (c) não sublocar, ceder ou emprestar o imóvel, no todo ou em parte, sem consentimento prévio e por escrito do(a) LOCADOR(A) (art. 13 da Lei nº 8.245/1991); (d) permitir a vistoria do imóvel pelo(a) LOCADOR(A), mediante aviso prévio; (e) comunicar imediatamente ao(à) LOCADOR(A) qualquer defeito ou dano cuja reparação caiba ao locador.`,
        `<strong>CLÁUSULA 8ª — DAS BENFEITORIAS:</strong> As benfeitorias necessárias serão indenizáveis, ainda que não autorizadas; as úteis, somente quando autorizadas por escrito pelo(a) LOCADOR(A); as voluptuárias não serão indenizáveis, podendo ser levantadas pelo(a) LOCATÁRIO(A) ao fim da locação, se possível sem dano ao imóvel (arts. 35 e 36 da Lei nº 8.245/1991).`,
        `<strong>CLÁUSULA 9ª — DA MORA:</strong> O atraso no pagamento do aluguel sujeita o(a) LOCATÁRIO(A) à multa de ${multaMora}% sobre o valor devido, acrescida de juros de ${jurosMora}% ao mês e de correção monetária pelo índice de reajuste previsto neste contrato.`,
        `<strong>CLÁUSULA 10ª — DA RESCISÃO ANTECIPADA:</strong> A parte que rescindir o presente contrato antes do prazo pagará à outra multa de ${multaResc} aluguéis, calculada de forma proporcional ao período restante do contrato (art. 4º da Lei nº 8.245/1991).`,
        `<strong>CLÁUSULA 11ª — DA VISTORIA:</strong> O imóvel é entregue ao(à) LOCATÁRIO(A) no estado descrito no termo de vistoria, que integra este contrato. Ao fim da locação, o imóvel deverá ser restituído no mesmo estado, ressalvado o desgaste decorrente do uso normal.`,
        `<strong>CLÁUSULA 12ª — DO FORO:</strong> Fica eleito o foro da comarca da situação do imóvel para dirimir quaisquer dúvidas ou litígios decorrentes deste contrato.`,
    ];
    return { saudacao: 'CONTRATO DE LOCAÇÃO RESIDENCIAL', corpo_paragrafos: paragrafos };
}

// Soma N meses a uma data "AAAA-MM-DD" (ou "DD/MM/AAAA") e devolve "DD/MM/AAAA".
// Só manipulação de texto/números — o dia pode rolar para o mês seguinte em
// meses curtos (ex.: 31/01 + 1 mês), o que é aceitável num modelo.
function somarMeses(dataStr, meses) {
    const v = String(dataStr || '').trim();
    let d, m, a;
    if (v.includes('/')) { const x = v.split('/'); d = +x[0]; m = +x[1]; a = +x[2]; }
    else { const x = v.split('-'); if (x.length !== 3) return ''; a = +x[0]; m = +x[1]; d = +x[2]; }
    if (!d || !m || !a || !meses) return '';
    const dt = new Date(a, m - 1 + parseInt(meses, 10), d);
    const dd = String(dt.getDate()).padStart(2, '0');
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    return `${dd}/${mm}/${dt.getFullYear()}`;
}

function gerarDeclaracaoResidencia(p) {
    // Declaração de residência — Lei nº 7.115/1983 (prova de residência) e
    // art. 299 do Código Penal (falsidade ideológica). Dois formatos: própria
    // (o declarante declara a própria residência) ou de terceiro (declara que
    // outra pessoa reside com ele).
    const declarante = p.declarante_nome || '____________________';
    const docDeclarante = formatarDoc(p.declarante_doc);
    const rgDeclarante = p.declarante_rg ? `, RG nº ${p.declarante_rg}` : '';
    const endereco = p.endereco_residencia || '____________________';
    const tempo = (p.tempo_residencia || '').trim();
    const tipo = (p.tipo_declaracao || 'propria').toLowerCase();
    let finalidade = (p.finalidade || '').trim();
    if (finalidade === 'outra') finalidade = (p.finalidade_outra || '').trim();
    const paragrafos = [];
    if (tipo === 'terceiro') {
        const morador = p.morador_nome || '____________________';
        const docMorador = formatarDoc(p.morador_doc);
        const vinculo = (p.morador_parentesco || '').trim();
        paragrafos.push(`Eu, <strong>${declarante}</strong>${docDeclarante ? ', inscrito(a) sob o CPF nº ' + docDeclarante : ''}${rgDeclarante}, DECLARO, para os devidos fins e sob as penas da lei, que <strong>${morador}</strong>${docMorador ? ', inscrito(a) sob o CPF nº ' + docMorador : ''}${vinculo ? ', ' + vinculo : ''}, reside comigo no endereço ${endereco}${tempo ? ', ' + tempo : ''}.`);
    } else {
        paragrafos.push(`Eu, <strong>${declarante}</strong>${docDeclarante ? ', inscrito(a) sob o CPF nº ' + docDeclarante : ''}${rgDeclarante}, DECLARO, para os devidos fins e sob as penas da lei, que resido no endereço ${endereco}${tempo ? ', ' + tempo : ''}.`);
    }
    if (finalidade) paragrafos.push(`A presente declaração destina-se a ${finalidade}.`);
    paragrafos.push('Declaro, ainda, estar ciente de que a falsidade desta declaração configura o crime de falsidade ideológica, previsto no art. 299 do Código Penal, e que a presente declaração foi prestada nos termos da Lei nº 7.115/1983, que dispõe sobre a prova de residência.');
    paragrafos.push('Por ser verdade, firmo a presente declaração.');
    return { saudacao: 'DECLARAÇÃO DE RESIDÊNCIA', corpo_paragrafos: paragrafos };
}

function gerarViagem(p) {
    let paragrafos = [];

    let docResp1 = formatarDocumento(p.resp1_cpf, p.resp1_doc);
    let textoQualificacao = `Eu, ${p.resp1_nome || '____________________'}, ${docResp1}`;

    if (p.dois_resps && p.resp2_nome) {
        let docResp2 = formatarDocumento(p.resp2_cpf, p.resp2_doc);
        textoQualificacao += `, e eu, ${p.resp2_nome || '____________________'}, ${docResp2}`;
    }

    let docMenor = p.menor_doc ? `portador(a) do documento nº ${p.menor_doc}` : `portador(a) do documento nº ____________________`;
    let tipoViagem = (p.viagem_tipo && p.viagem_tipo.toLowerCase() === 'internacional') ? 'internacional' : 'nacional';

    textoQualificacao += `, na qualidade de pais/responsáveis legais do(a) menor ${p.menor_nome || '____________________'}, nascido(a) em ${p.menor_nascimento || '___/___/____'}, ${docMenor}, AUTORIZO(AMOS) EXPRESSAMENTE a referida criança/adolescente a realizar viagem ${tipoViagem}, conforme as especificações descritas nesta autorização.`;

    paragrafos.push(textoQualificacao);

    let destino = p.destino || '____________________';
    let dataIda = p.data_ida || '___/___/____';
    let dataVolta = p.data_volta || '___/___/____';
    paragrafos.push(`A presente autorização é válida exclusivamente para a viagem com destino a ${destino}, com partida em ${dataIda} e retorno previsto para ${dataVolta}. Qualquer alteração nas datas ou destino requer uma nova autorização formal.`);

    if (p.acompanhante_tipo === 'desacompanhado') {
        paragrafos.push(`O(A) menor viajará desacompanhado(a), sob os cuidados e responsabilidade da companhia de transporte, conforme as normas vigentes.        `);
    } else {
        let docAcomp = formatarDocumento(p.acompanhante_cpf, p.acompanhante_doc);
        let nomeAcomp = p.acompanhante_nome || '____________________';
        let parentescoAcomp = p.acompanhante_parentesco || '____________________';
        paragrafos.push(`O(A) menor viajará acompanhado(a) por ${nomeAcomp}, ${docAcomp}, que possui parentesco/vínculo de ${parentescoAcomp} com o(a) menor, sendo este(a) responsável por sua segurança, saúde e bem-estar durante toda a viagem.
            `);
    }

    paragrafos.push(`Ressalto que esta autorização é concedida em caráter específico para o trajeto e período supramencionados, não conferindo poderes gerais ou irrestritos, devendo ser apresentada às autoridades competentes sempre que solicitada.`);

    return { saudacao: "", corpo_paragrafos: paragrafos };
}

// Converte "DD/MM/AAAA" (formulário) ou "AAAA-MM-DD" em Date (meia-noite
// local) ou null se inválida. Usada para conferir as datas das teses de
// multa antes de afirmar qualquer fato no documento.
function parseDataBR(str) {
    if (!str || typeof str !== 'string') return null;
    const s = str.trim();
    let dia, mes, ano;
    const br = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (br) { dia = +br[1]; mes = +br[2]; ano = +br[3]; }
    else {
        const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!iso) return null;
        ano = +iso[1]; mes = +iso[2]; dia = +iso[3];
    }
    if (mes < 1 || mes > 12 || dia < 1 || dia > 31) return null;
    const d = new Date(ano, mes - 1, dia);
    if (d.getFullYear() !== ano || d.getMonth() !== mes - 1 || d.getDate() !== dia) return null;
    return d;
}

// --- RECURSO DE MULTA: ARGUMENTAÇÃO POR SITUAÇÃO (template determinístico, sem IA) ---
// Fundamentação verificada em fonte atual (dez/2026): CTB (Lei 9.503/1997, texto
// compilado no Planalto), Res. CONTRAN 798/2020 e jurisprudência do STJ.
// O parágrafo da situação é fixo e entra no documento DEPOIS do parágrafo com
// os fatos (gerado pela IA ou fallback) — fatos primeiro, direito depois.
// Correções aplicadas (dez/2026):
// - art. 281, § 1º (a Lei 14.304/2022 renumerou o antigo parágrafo único);
// - Súmula 585 do STJ NÃO citada: trata só de IPVA, não de multa. A posição
//   atual do STJ (PUIL 1.556/SP; AgInt no REsp 2.078.565/RS) aplica o art. 134
//   literalmente para multas: sem comunicação da venda, o ex-proprietário
//   responde solidariamente. A transferência se pede pelo art. 134 (60 dias,
//   responsabilidade até a data da comunicação) + art. 257, § 7º (indicação
//   do real infrator em 30 dias da notificação da autuação);
// - Res. CONTRAN 798/2020: só existem medidor fixo e portátil (não há "móvel");
//   alterada pela Res. 804/2020 (Res. 925/2022 e 970/2022 NÃO a alteram);
// - linguagem "enseja o arquivamento" (não "impõe o cancelamento") para não
//   conflitar com o aviso de que nenhum recurso garante o resultado;
// - o prazo de 30 dias do art. 281, § 1º, II opera o ARQUIVAMENTO do auto;
//   a "decadência do direito de punir" é do art. 282, §§ 6º e 7º (prazo de
//   180/360 dias da notificação da penalidade), não do prazo de 30 dias.
// Ausência de situação mantém o comportamento anterior: sem parágrafo extra.
const ARGUMENTOS_MULTA = {
    radar_sem_sinalizacao: {
        titulo: 'Multa de radar (velocidade) sem sinalização adequada',
        paragrafo: `No que se refere à fiscalização eletrônica de velocidade, a Resolução CONTRAN nº 798/2020 (com a redação dada pela Resolução CONTRAN nº 804/2020) exige que os locais fiscalizados por medidor de velocidade do tipo fixo sejam precedidos de sinalização com placa R-19, indicando o limite máximo de velocidade permitido no trecho (arts. 10 e 11 e Anexo IV), e veda a instalação de medidor fixo de modo velado ou não ostensivo (art. 6º, § 4º), assim como exige que o medidor do tipo portátil seja operado ostensivamente, por agente de trânsito uniformizado, sem obstrução da visibilidade do equipamento e de seu operador (art. 7º, § 4º). Some-se a isso o art. 90 do Código de Trânsito Brasileiro, segundo o qual não serão aplicadas as sanções previstas no Código por inobservância à sinalização quando esta for insuficiente ou incorreta, cabendo ao órgão de trânsito a sua implantação. No caso em tela, a sinalização regulamentadora de velocidade no local da autuação era inexistente, insuficiente ou incorreta, de modo que o condutor não tinha como conhecer o limite aplicável ao trecho, o que vicia a autuação e enseja o seu arquivamento.`
    },
    prazo_30_dias: {
        titulo: 'Notificação da autuação fora do prazo de 30 dias',
        paragrafo: `O art. 281, § 1º, inciso II, do Código de Trânsito Brasileiro determina que o auto de infração será arquivado e seu registro julgado insubsistente se, no prazo máximo de trinta dias contados da data do cometimento da infração, não for expedida a notificação da autuação. Conforme a data de expedição constante da própria notificação, o prazo legal foi ultrapassado no presente caso, impondo-se, por força expressa da lei, o arquivamento do auto de infração e o julgamento de sua insubsistência.`
    },
    veiculo_vendido: {
        titulo: 'Veículo já vendido quando a multa ocorreu',
        paragrafo: `O veículo objeto da autuação já havia sido vendido antes da data da infração, conforme comprovante de transferência em anexo. Nos termos do art. 134 do Código de Trânsito Brasileiro, o antigo proprietário deve comunicar a venda ao órgão de trânsito no prazo de 60 (sessenta) dias, sob pena de responder solidariamente pelas penalidades impostas até a data da comunicação. No presente caso, a transferência foi realizada antes da infração, conforme o documento anexo, e a responsabilidade pela infração deve recair sobre o adquirente, que deve ser indicado como real infrator nos termos do art. 257, § 7º, do mesmo Código. Assim, não pode o requerente responder por penalidade relativa a infração cometida quando já não era mais o proprietário do veículo, devendo ser excluída a sua responsabilidade quanto à presente autuação, com o redirecionamento da autuação e da respectiva pontuação ao adquirente identificado no comprovante de transferência em anexo.`
    },
    auto_inconsistente: {
        titulo: 'Auto de infração com erro ou dados inconsistentes',
        paragrafo: `O art. 280 do Código de Trânsito Brasileiro exige que do auto de infração constem, entre outros elementos, a tipificação da infração, o local, a data e a hora do seu cometimento, os caracteres da placa de identificação do veículo, sua marca e espécie, e a identificação do órgão ou entidade e da autoridade ou agente autuador. O auto de infração em questão apresenta erro ou inconsistência em seus dados essenciais, conforme detalhado pelo requerente no relato acima, o que o torna inconsistente ou irregular. Nessa hipótese, o art. 281, § 1º, inciso I, do mesmo Código determina o arquivamento do auto de infração e que seu registro seja julgado insubsistente.`
    },
    sinalizacao_deficiente: {
        titulo: 'Sinalização inexistente, apagada ou incorreta no local',
        paragrafo: `O art. 90 do Código de Trânsito Brasileiro dispõe que não serão aplicadas as sanções previstas no Código por inobservância à sinalização quando esta for insuficiente ou incorreta, sendo o órgão ou entidade de trânsito com circunscrição sobre a via o responsável pela sua implantação, respondendo pela sua falta, insuficiência ou incorreta colocação (art. 90, § 1º). No local da autuação, a sinalização era inexistente, apagada, insuficiente ou incorreta, de modo que não se podia exigir do condutor o cumprimento de uma determinação que não lhe foi adequadamente comunicada, o que vicia a autuação e enseja o seu arquivamento.`
    },
    // 'outra' (dez/2026): parágrafo genérico e conservador — pede a verificação
    // da regularidade formal do auto sem afirmar tese específica. Antes, a
    // opção não tinha parágrafo fixo e a IA improvisava a tese sozinha.
    outra: {
        titulo: 'Outra situação (nenhuma das acima)',
        paragrafo: `O requerente requer a apreciação da presente defesa e a verificação da regularidade formal do auto de infração, em especial quanto aos requisitos do art. 280 do Código de Trânsito Brasileiro, que exige que do auto constem, entre outros elementos, a tipificação da infração, o local, a data e a hora do seu cometimento, os caracteres da placa de identificação do veículo, sua marca e espécie, e a identificação do órgão ou entidade e da autoridade ou agente autuador. Caso constatada irregularidade no auto de infração, requer-se o seu arquivamento e o julgamento de insubsistência de seu registro, nos termos do art. 281, § 1º, do mesmo Código.`
    }
};

async function gerarMulta(p) {
    const motivoBruto = (p.motivo || '').trim();
    const fallbackParagrafo = `No entanto, a referida autuação não merece prosperar pelos seguintes motivos: ${motivoBruto || '________________________________________'}. Diante dos fatos narrados, restam evidentes as falhas e inconsistências que justificam a anulação da penalidade, em respeito aos princípios constitucionais da ampla defesa e do contraditório, bem como às normas do Código de Trânsito Brasileiro.`;

    // Situação escolhida no formulário: argumentação pronta (template em código).
    const situacaoEscolhida = ARGUMENTOS_MULTA[(p.situacao || '').trim()] || null;

    // Checagens situação × datas (dez/2026): os parágrafos fixos afirmam fatos
    // (prazo estourado, venda anterior à infração) que o sistema nunca conferia.
    // A tese só é afirmada quando as datas informadas a confirmam; sem
    // confirmação, entra o parágrafo condicional (pede a conferência ao órgão)
    // e o pedido final neutro — o documento nunca afirma um fato que as datas
    // não confirmam. null = sem datas para conferir.
    // Fica ANTES da chamada à IA: quando a venda NÃO está confirmada (venda
    // depois da multa ou no mesmo dia), a IA não é chamada para o parágrafo
    // de fatos — ela concluía que a venda "exime" o recorrente mesmo com a
    // venda posterior à infração, contradizendo o trecho condicional. O mesmo
    // vale para o prazo de 30 dias não confirmado (notificação expedida dentro
    // dos 30 dias): a IA poderia afirmar o decurso do prazo mesmo com as
    // datas mostrando o contrário. Nesses casos fica só o fallback (relato do
    // condutor + texto genérico), sem nenhuma afirmação sobre a venda ou o
    // prazo.
    const situacaoKey = (p.situacao || '').trim();
    const dataInfracao = parseDataBR(p.data_multa);
    const dataExpedicao = parseDataBR(p.data_expedicao);
    const dataVenda = parseDataBR(p.data_venda);
    const DIAS_30_MS = 30 * 24 * 60 * 60 * 1000;
    let prazoConfirmado = null;
    if (situacaoKey === 'prazo_30_dias' && dataInfracao && dataExpedicao) {
        prazoConfirmado = (dataExpedicao - dataInfracao) > DIAS_30_MS;
    }
    let vendaConfirmada = null;
    if (situacaoKey === 'veiculo_vendido' && dataInfracao && dataVenda) {
        vendaConfirmada = dataVenda < dataInfracao;
    }
    const vendaNaoConfirmada = situacaoKey === 'veiculo_vendido' && vendaConfirmada === false;
    const prazoNaoConfirmado = situacaoKey === 'prazo_30_dias' && prazoConfirmado === false;

    let argumentoParagrafo = fallbackParagrafo;
    // Sem IA, o texto é determinístico (fallback) — nada pendente.
    let aiOk = !motivoBruto || vendaNaoConfirmada || prazoNaoConfirmado;
    if (motivoBruto && !vendaNaoConfirmada && !prazoNaoConfirmado) {
        let systemPrompt = `Você é especialista em defesa de autuações de trânsito no Brasil (Código de Trânsito Brasileiro - CTB). Escreva APENAS UM parágrafo de argumentação jurídica formal em português para um recurso/defesa prévia de multa de trânsito.
INTERPRETE o relato do condutor (que pode ter erros de português ou linguagem informal) e redija DO ZERO com as SUAS palavras, corrigindo a linguagem e organizando os fatos.
REGRAS OBRIGATÓRIAS: (1) Use exclusivamente os fatos descritos pelo condutor; NÃO invente fatos, datas, valores, locais ou circunstâncias que não foram informados. (2) Só cite número de artigo do CTB se tiver certeza de que ele existe e se aplica ao caso; na dúvida, refira-se de forma genérica ("conforme o Código de Trânsito Brasileiro", "princípios do devido processo legal, do contraditório e da ampla defesa") SEM inventar número. (3) NÃO prometa nem garanta resultado (cancelamento certo, absolvição); use linguagem de pedido e argumentação. (4) Se os fatos relatados forem vagos ou insuficientes, argumente de forma conservadora com base em vícios formais genéricos do auto de infração, sem fabricar detalhes. Não use saudação nem frases de abertura/encerramento — devolva só o parágrafo. Tom formal, técnico, objetivo.`;
        if (situacaoEscolhida) {
            // O parágrafo fixo da situação já traz a fundamentação legal; este
            // parágrafo deve conter só os fatos, para vir antes dele no documento.
            systemPrompt += `\nREGRA ADICIONAL: o documento já contém um parágrafo próprio com a fundamentação legal da situação selecionada. Neste parágrafo, relate APENAS os fatos descritos pelo condutor, de forma clara e organizada, SEM repetir artigos do CTB ou a fundamentação jurídica — esses já constam no parágrafo próprio.`;
        }
        const situacaoLinha = situacaoEscolhida ? `Situação selecionada pelo condutor: ${situacaoEscolhida.titulo}\n` : '';
        const userPrompt = `${situacaoLinha}Situação relatada pelo condutor: "${motivoBruto}"\nAuto de Infração: ${p.auto_infracao || 'não informado'}\nData da autuação: ${p.data_multa || 'não informada'}\nVeículo: ${p.modelo || 'não informado'}, placa ${p.placa || 'não informada'}`;
        const r = await gerarTextoIA(systemPrompt, userPrompt, fallbackParagrafo);
        argumentoParagrafo = r.text;
        aiOk = r.ok;
    }

    // Parágrafo da situação: o fixo só entra quando a tese está confirmada
    // (ou quando não depende de datas). Sem confirmação, entra o condicional.
    let paragrafoSituacao = situacaoEscolhida ? situacaoEscolhida.paragrafo : null;
    if (situacaoKey === 'prazo_30_dias' && prazoConfirmado !== true) {
        const dInf = formatarDataBR(p.data_multa);
        const dExp = formatarDataBR(p.data_expedicao);
        paragrafoSituacao = prazoConfirmado === false
            ? `Pelas datas informadas no presente recurso — infração em ${dInf} e expedição da notificação em ${dExp} —, a notificação da autuação parece ter sido expedida dentro do prazo máximo de trinta dias contados da data do cometimento da infração, previsto no art. 281, § 1º, inciso II, do Código de Trânsito Brasileiro. Requer-se, ainda assim, a conferência da data de expedição constante da própria notificação e, somente caso constatado que a expedição ocorreu após o referido prazo, o arquivamento do auto de infração e o julgamento de insubsistência de seu registro.`
            : `Requer-se a verificação da data de expedição da notificação da autuação, uma vez que o art. 281, § 1º, inciso II, do Código de Trânsito Brasileiro determina o arquivamento do auto de infração e o julgamento de insubsistência de seu registro se, no prazo máximo de trinta dias contados da data do cometimento da infração, não for expedida a notificação da autuação. Como ${!dataExpedicao ? 'a data de expedição' : 'a data da infração'} não foi informada no presente recurso, não é possível afirmar o decurso do prazo apenas com os dados aqui constantes; caso a conferência da própria notificação constate que a expedição ocorreu após o prazo legal, impõe-se o arquivamento do auto de infração e o julgamento de sua insubsistência.`;
    }
    if (situacaoKey === 'veiculo_vendido' && vendaConfirmada !== true) {
        const dInf = formatarDataBR(p.data_multa);
        const dVen = formatarDataBR(p.data_venda);
        paragrafoSituacao = vendaConfirmada === false
            ? `Pelas datas informadas no presente recurso — infração em ${dInf} e venda/transferência do veículo em ${dVen} —, a transferência parece ter ocorrido após a data da infração. Requer-se a conferência da data da transferência constante do comprovante em anexo e, somente caso confirmado que a transferência ocorreu antes da infração, a exclusão da responsabilidade do requerente quanto à presente autuação, com o redirecionamento da autuação e da respectiva pontuação ao adquirente, que deve ser indicado como real infrator nos termos do art. 257, § 7º, do Código de Trânsito Brasileiro, observado o art. 134 do mesmo Código.`
            : `O requerente informa que o veículo objeto da autuação já havia sido vendido antes da data da infração. Nos termos do art. 134 do Código de Trânsito Brasileiro, o antigo proprietário deve comunicar a venda ao órgão de trânsito no prazo de 60 (sessenta) dias, sob pena de responder solidariamente pelas penalidades impostas até a data da comunicação. Como ${!dataVenda ? 'a data da transferência' : 'a data da infração'} não foi informada no presente recurso, requer-se a verificação da data constante do comprovante de transferência em anexo e, caso confirmado que a transferência ocorreu antes da infração, a exclusão da responsabilidade do requerente quanto à presente autuação, com o redirecionamento da autuação e da respectiva pontuação ao adquirente, que deve ser indicado como real infrator nos termos do art. 257, § 7º, do mesmo Código.`;
    }

    const paragrafosMulta = [
        `Eu, ${p.nome || '____________________'}, inscrito(a) no CPF sob o nº ${p.cpf || '___________'}, portador(a) da CNH nº ${p.cnh || '___________'}, residente e domiciliado(a) em ${p.endereco || '____________________'}, ${p.cidade_uf || ''}, na qualidade de proprietário/condutor do veículo modelo ${p.modelo || '___________'}, Placa ${p.placa || '___________'}, venho, respeitosamente, à presença de Vossa Senhoria, interpor RECURSO / DEFESA PRÉVIA contra a autuação de trânsito em epígrafe.`,
        `O requerente foi notificado da suposta infração registrada no Auto de Infração nº ${p.auto_infracao || '___________'}, que teria ocorrido na data de ${p.data_multa || '___/___/____'}.                    `
    ];
    // Pedido final: o redirecionamento (veículo vendido) só é pedido quando a
    // alienação anterior à infração está confirmada pelas datas; o arquivamento
    // direto só é pedido quando a tese da situação está confirmada (ou não
    // depende de datas). Sem confirmação — ou sem tese definida ('outra') — o
    // pedido é neutro: apreciação da defesa e arquivamento apenas caso
    // constatada irregularidade. Um pedido incompatível com a situação fática
    // não é conhecido (Res. CONTRAN 900/2022, art. 4º, IV).
    const pedidoNeutro = `Diante do exposto, REQUER-SE o recebimento e a apreciação da presente defesa e, caso constatada irregularidade no auto de infração, o seu arquivamento e o julgamento de insubsistência de seu registro (art. 281, § 1º, do Código de Trânsito Brasileiro), bem como o cancelamento da penalidade de multa eventualmente imposta e a exclusão de qualquer pontuação vinculada ao prontuário do requerente.`;
    let pedidoFinal;
    if (situacaoKey === 'veiculo_vendido') {
        pedidoFinal = vendaConfirmada === true
            ? `Diante do exposto, REQUER-SE o recebimento e o acolhimento da presente manifestação, para reconhecer a alienação anterior à data da infração e excluir a responsabilidade do requerente sobre o Auto de Infração, promovendo-se o redirecionamento da autuação, da penalidade e da respectiva pontuação ao adquirente identificado no comprovante de transferência em anexo, nos termos do art. 134 do Código de Trânsito Brasileiro.`
            : `Diante do exposto, REQUER-SE o recebimento e a apreciação da presente manifestação e, caso confirmada a alienação anterior à data da infração, a exclusão da responsabilidade do requerente sobre o Auto de Infração, promovendo-se o redirecionamento da autuação, da penalidade e da respectiva pontuação ao adquirente identificado no comprovante de transferência em anexo, nos termos do art. 134 do Código de Trânsito Brasileiro.`;
    } else if (situacaoKey === 'outra' || (situacaoKey === 'prazo_30_dias' && prazoConfirmado !== true)) {
        pedidoFinal = pedidoNeutro;
    } else {
        pedidoFinal = `Diante do exposto, REQUER-SE o recebimento e o acolhimento da presente manifestação, determinando-se o arquivamento do Auto de Infração, o julgamento de insubsistência de seu registro (art. 281, § 1º, do Código de Trânsito Brasileiro), o cancelamento da penalidade de multa eventualmente imposta e a exclusão de qualquer pontuação vinculada ao prontuário do requerente.`;
    }
    // Ordem no documento: fatos (relato) primeiro, depois o direito (parágrafo
    // fixo da situação), por fim o pedido.
    paragrafosMulta.push(argumentoParagrafo);
    if (paragrafoSituacao) paragrafosMulta.push(paragrafoSituacao);
    paragrafosMulta.push(pedidoFinal);

    return {
        aiOk: aiOk,
        doc: {
            saudacao: `Ao Ilmo. Sr. Diretor do ${p.orgao || 'Órgão de Trânsito'} ou Presidente da JARI`,
            corpo_paragrafos: paragrafosMulta
        }
    };
}

function gerarReembolsoPassagem(p) {
    return {
        saudacao: `À Companhia Aérea ${p.cia || '____________________'} - A/C Departamento Jurídico e Atendimento ao Cliente`,
        corpo_paragrafos: [
            `Eu, ${p.nome || '____________________'}, portador(a) do CPF nº ${p.cpf || '___________'}, venho por meio desta Notificação Extrajudicial solicitar o reembolso de passagem aérea cancelada, conforme os dados abaixo.`,
            `Reserva: ${p.reserva || '___________'} | Voo: ${p.voo || '___'} | Data do voo: ${p.data_voo || '___/___/____'}`,
            `Valor pago: ${p.valor_pago || 'R$ ______,__'} | Companhia: ${p.cia || '____________________'} | Motivo: ${p.motivo || '____________________'}`,
            `O art. 740 do Código Civil prevê que o passageiro tem direito a rescindir o contrato de transporte antes de iniciada a viagem, sendo-lhe devida a restituição do valor da passagem, podendo a transportadora reter até 5% a título de multa compensatória.`,
            `Diante do exposto, exijo o reembolso do valor pago, com a dedução máxima de 5% a título de multa compensatória (Art. 740, § 3º, CC), no prazo de 7 (sete) dias úteis, sob pena de adoção das medidas judiciais cabíveis.`
        ]
    };
}

function escHtmlFrente2(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function parseNumFrente2(v) {
    v = String(v || '').replace(/[^0-9,.-]/g, '');
    if (v.indexOf(',') >= 0) v = v.replace(/\./g, '').replace(',', '.');
    var n = parseFloat(v); return isNaN(n) ? 0 : n;
}
function brlFrente2(n) {
    return 'R$ ' + Number(n).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}
function dataBRFrente2(iso) {
    if (!iso) return '____/____/________';
    var p = String(iso).split('-');
    return p.length === 3 ? p[2] + '/' + p[1] + '/' + p[0] : iso;
}
function tabelaParcelasFrente2(valorTotal, numParcelas, dataPrimeiraISO) {
    var base = Math.floor(valorTotal / numParcelas * 100) / 100;
    var parcelas = []; var soma = 0;
    var p = String(dataPrimeiraISO).split('-');
    var ano = parseInt(p[0], 10), mes = parseInt(p[1], 10), dia = parseInt(p[2], 10);
    for (var i = 0; i < numParcelas; i++) {
        var valor = (i === numParcelas - 1) ? Math.round((valorTotal - soma) * 100) / 100 : base;
        soma = Math.round((soma + valor) * 100) / 100;
        var m = mes - 1 + i; var a = ano + Math.floor(m / 12); var mm = (m % 12) + 1;
        var ultimoDia = new Date(a, mm, 0).getDate(); var d = Math.min(dia, ultimoDia);
        parcelas.push({ numero: i + 1, valor: valor, vencimento: String(d).padStart(2, '0') + '/' + String(mm).padStart(2, '0') + '/' + a });
    }
    return parcelas;
}

function gerarAcordoConfissaoDivida(p) {
    var total = parseNumFrente2(p.valor_total);
    var n = Math.max(1, Math.min(120, parseInt(p.num_parcelas, 10) || 1));
    var parcelas = tabelaParcelasFrente2(total, n, p.data_primeira);
    var linhas = parcelas.map(function (x) {
        return '<tr><td>' + x.numero + '</td><td>' + x.vencimento + '</td><td>' + brlFrente2(x.valor) + '</td></tr>';
    }).join('');
    var tabela = '<table style="width:100%;border-collapse:collapse;font-size:14px;margin:12px 0;">'
        + '<tr><th style="border:1px solid #cbd5e1;padding:6px 8px;text-align:left;">Parcela</th>'
        + '<th style="border:1px solid #cbd5e1;padding:6px 8px;text-align:left;">Vencimento</th>'
        + '<th style="border:1px solid #cbd5e1;padding:6px 8px;text-align:left;">Valor</th></tr>' + linhas + '</table>';
    return {
        saudacao: 'ACORDO E CONFISSÃO DE DÍVIDA',
        corpo_paragrafos: [
            'Pelo presente instrumento particular, <strong>' + escHtmlFrente2(p.devedor_nome) + '</strong>, inscrito(a) sob o CPF/CNPJ nº ' + escHtmlFrente2(p.devedor_doc || '____________________') + ', doravante denominado(a) <strong>DEVEDOR(A)</strong>, reconhece e confessa dever a <strong>' + escHtmlFrente2(p.credor_nome) + '</strong>, inscrito(a) sob o CPF/CNPJ nº ' + escHtmlFrente2(p.credor_doc || '____________________') + ', doravante denominado(a) <strong>CREDOR(A)</strong>, a quantia líquida e certa de <strong>' + brlFrente2(total) + '</strong>, originada de ' + escHtmlFrente2(p.origem) + '.',
            '<strong>Cláusula 1ª — Do pagamento.</strong> O(A) DEVEDOR(A) pagará a dívida em ' + n + ' parcela(s) mensal(is) e sucessiva(s), conforme a tabela abaixo, por Pix, transferência ou outro meio combinado entre as partes, valendo o comprovante como recibo de cada parcela:' + tabela,
            '<strong>Cláusula 2ª — Do atraso.</strong> O atraso no pagamento de qualquer parcela sujeitará o(a) DEVEDOR(A) a multa de ' + escHtmlFrente2(p.multa_pct || '2') + '% sobre o valor em atraso, juros de mora de ' + escHtmlFrente2(p.juros_pct || '1') + '% ao mês e atualização monetária pelo IPCA, contados do vencimento até o efetivo pagamento.',
            '<strong>Cláusula 3ª — Do vencimento antecipado.</strong> O atraso superior a 30 (trinta) dias em qualquer parcela torna vencidas antecipadamente todas as parcelas restantes, podendo o(a) CREDOR(A) cobrar o saldo total de uma só vez.',
            '<strong>Cláusula 4ª — Da quitação.</strong> Pagas todas as parcelas, o(a) CREDOR(A) dará plena e geral quitação da dívida aqui confessada, nada mais podendo reclamar a esse título.',
            '<strong>Cláusula 5ª — Disposições gerais.</strong> A presente confissão não importa novação da dívida original. Assinado pelo(a) DEVEDOR(A) e por duas testemunhas, este instrumento constitui título executivo extrajudicial, nos termos do art. 784, III, do Código de Processo Civil. Fica eleito o foro da comarca de ' + escHtmlFrente2(p.cidade) + ' para dirimir qualquer questão decorrente deste acordo.'
        ],
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.devedor_nome || 'Devedor(a)') + ' (Devedor(a))\n\n\n___________________________________\n' + (p.credor_nome || 'Credor(a)') + ' (Credor(a))'
            + '\n\n\n___________________________________\nTestemunha 1: ' + (p.testemunha1 || '____________________')
            + '\n\n\n___________________________________\nTestemunha 2: ' + (p.testemunha2 || '____________________')
    };
}

function gerarAutorizacaoPasseioEscolar(p) {
    var paragrafos = [
        'Eu, <strong>' + escHtmlFrente2(p.responsavel_nome) + '</strong>, inscrito(a) no CPF sob o nº ' + escHtmlFrente2(p.responsavel_doc || '____________________') + ', na qualidade de ' + escHtmlFrente2(p.parentesco) + ' e responsável legal, <strong>AUTORIZO</strong> a participação de <strong>' + escHtmlFrente2(p.crianca_nome) + '</strong>'
        + (p.crianca_nascimento ? ', nascido(a) em ' + dataBRFrente2(p.crianca_nascimento) : '')
        + (p.turma ? ', aluno(a) da turma ' + escHtmlFrente2(p.turma) : '')
        + ', no passeio escolar organizado pela <strong>' + escHtmlFrente2(p.escola) + '</strong>, com destino a <strong>' + escHtmlFrente2(p.destino) + '</strong>, no dia <strong>' + dataBRFrente2(p.data_passeio) + '</strong>'
        + (p.horario_saida ? ', com saída às ' + escHtmlFrente2(p.horario_saida) : '')
        + (p.horario_retorno ? ' e retorno previsto às ' + escHtmlFrente2(p.horario_retorno) : '') + '.',
        'Autorizo, ainda, o transporte da criança no veículo contratado pela escola para o trajeto de ida e volta, bem como a adoção das providências urgentes de saúde que se fizerem necessárias durante o passeio, devendo a escola me comunicar imediatamente pelo telefone ' + escHtmlFrente2(p.telefone_emergencia) + '.'
    ];
    if (p.observacoes) paragrafos.push('<strong>Observações de saúde:</strong> ' + escHtmlFrente2(p.observacoes));
    paragrafos.push('Declaro estar ciente das informações do passeio repassadas pela escola e de que esta autorização vale exclusivamente para a atividade e a data acima indicadas, não transferindo guarda nem autorizando viagem diversa.');
    return {
        saudacao: 'AUTORIZAÇÃO PARA PASSEIO ESCOLAR',
        corpo_paragrafos: paragrafos,
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.responsavel_nome || 'Responsável') + '\n(' + (p.parentesco || 'responsável legal') + ' / responsável legal)\nTelefone: ' + (p.telefone_emergencia || '')
    };
}

function gerarAutorizacaoRetiradaCriancaEscola(p) {
    var validade = p.validade_tipo === 'dia'
        ? 'exclusivamente no dia <strong>' + dataBRFrente2(p.data_inicio) + '</strong>'
        : 'no período de <strong>' + dataBRFrente2(p.data_inicio) + '</strong>' + (p.data_fim ? ' a <strong>' + dataBRFrente2(p.data_fim) + '</strong>' : ' até comunicação escrita em contrário');
    var paragrafos = [
        'Eu, <strong>' + escHtmlFrente2(p.responsavel_nome) + '</strong>, inscrito(a) no CPF sob o nº ' + escHtmlFrente2(p.responsavel_doc || '____________________') + ', na qualidade de ' + escHtmlFrente2(p.parentesco) + ' e responsável legal, <strong>AUTORIZO</strong> a <strong>' + escHtmlFrente2(p.escola) + '</strong> a entregar <strong>' + escHtmlFrente2(p.crianca_nome) + '</strong>'
        + (p.turma ? ', aluno(a) da turma ' + escHtmlFrente2(p.turma) : '')
        + ', a <strong>' + escHtmlFrente2(p.autorizado_nome) + '</strong>, inscrito(a) sob o documento nº ' + escHtmlFrente2(p.autorizado_doc) + ', ' + escHtmlFrente2(p.autorizado_parentesco) + ' da criança'
        + (p.autorizado_telefone ? ', telefone ' + escHtmlFrente2(p.autorizado_telefone) : '') + ', ' + validade + '.',
        'A pessoa autorizada deverá apresentar documento de identidade na retirada. Em caso de dúvida, a escola poderá confirmar comigo pelo telefone ' + escHtmlFrente2(p.telefone_emergencia) + ' antes da entrega.'
    ];
    if (p.observacoes) paragrafos.push('<strong>Observações:</strong> ' + escHtmlFrente2(p.observacoes));
    paragrafos.push('Esta autorização pode ser revogada por mim a qualquer momento, mediante comunicação escrita à escola, e não transfere guarda nem poder familiar.');
    return {
        saudacao: 'AUTORIZAÇÃO PARA RETIRADA DE CRIANÇA NA ESCOLA',
        corpo_paragrafos: paragrafos,
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.responsavel_nome || 'Responsável') + '\n(' + (p.parentesco || 'responsável legal') + ' / responsável legal)\nTelefone: ' + (p.telefone_emergencia || '')
    };
}

function gerarTermoVistoriaImovel(p) {
    var tipo = p.tipo_vistoria === 'saida' ? 'saída (devolução do imóvel)' : 'entrada (entrega das chaves ao locatário)';
    var linhas = String(p.descricao_comodos || '').split('\n').filter(function (x) { return x.trim(); })
        .map(function (x) { return '<tr><td style="border:1px solid #cbd5e1;padding:6px 8px;">' + escHtmlFrente2(x.trim()) + '</td></tr>'; }).join('');
    var paragrafos = [
        'As partes abaixo assinadas, <strong>' + escHtmlFrente2(p.locador_nome) + '</strong>, inscrito(a) sob o CPF/CNPJ nº ' + escHtmlFrente2(p.locador_doc || '____________________') + ', doravante <strong>LOCADOR(A)</strong>, e <strong>' + escHtmlFrente2(p.locatario_nome) + '</strong>, inscrito(a) sob o CPF/CNPJ nº ' + escHtmlFrente2(p.locatario_doc || '____________________') + ', doravante <strong>LOCATÁRIO(A)</strong>, registram neste termo a vistoria de <strong>' + tipo + '</strong> do imóvel situado em <strong>' + escHtmlFrente2(p.imovel_endereco) + '</strong>, realizada em <strong>' + dataBRFrente2(p.data_vistoria) + '</strong>.',
        '<strong>Estado do imóvel, cômodo a cômodo:</strong><table style="width:100%;border-collapse:collapse;font-size:14px;margin:12px 0;">' + linhas + '</table>'
    ];
    if (p.chaves) paragrafos.push('<strong>Chaves e controles:</strong> ' + escHtmlFrente2(p.chaves) + '.');
    var med = [];
    if (p.leitura_agua) med.push('água: ' + escHtmlFrente2(p.leitura_agua));
    if (p.leitura_luz) med.push('luz: ' + escHtmlFrente2(p.leitura_luz));
    if (med.length) paragrafos.push('<strong>Leitura dos medidores:</strong> ' + med.join('; ') + '.');
    if (p.observacoes) paragrafos.push('<strong>Observações:</strong> ' + escHtmlFrente2(p.observacoes));
    paragrafos.push(p.tipo_vistoria === 'saida'
        ? 'As partes declaram que o estado acima foi conferido em conjunto na devolução do imóvel, servindo este termo, comparado à vistoria de entrada, para apuração de eventuais danos além do desgaste do uso normal (Lei nº 8.245/1991, art. 23, III).'
        : 'As partes declaram que o estado acima foi conferido em conjunto na entrega das chaves, comprometendo-se o(a) LOCATÁRIO(A) a devolver o imóvel no mesmo estado, salvo as deteriorações decorrentes do uso normal (Lei nº 8.245/1991, art. 23, III).');
    return {
        saudacao: 'TERMO DE VISTORIA DE IMÓVEL',
        corpo_paragrafos: paragrafos,
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.locador_nome || 'Locador(a)') + ' (Locador(a))\n\n\n___________________________________\n' + (p.locatario_nome || 'Locatário(a)') + ' (Locatário(a))'
    };
}

function gerarPedidoDemissao(p) {
    var aviso;
    if (p.aviso_opcao === 'cumprir') {
        var d = new Date(p.data_carta + 'T12:00:00');
        d.setDate(d.getDate() + 30);
        var ultimo = String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
        aviso = 'Cumprirei o aviso prévio de 30 (trinta) dias, contados a partir do dia seguinte ao desta carta, sendo meu último dia de trabalho <strong>' + ultimo + '</strong>, nos termos do art. 487, II, da CLT.';
    } else if (p.aviso_opcao === 'pedir-dispensa') {
        aviso = 'Solicito, respeitosamente, a dispensa do cumprimento do aviso prévio de 30 (trinta) dias, ficando no aguardo da confirmação da empresa por escrito.';
    } else {
        aviso = 'Comunico que não cumprirei o aviso prévio, estando ciente de que a empresa poderá descontar os salários correspondentes ao período, nos termos do art. 487, § 2º, da CLT.';
    }
    return {
        saudacao: 'PEDIDO DE DEMISSÃO',
        corpo_paragrafos: [
            'À <strong>' + escHtmlFrente2(p.empresa_nome) + '</strong>' + (p.empresa_doc ? ', inscrita no CNPJ sob o nº ' + escHtmlFrente2(p.empresa_doc) : '') + '.',
            'Eu, <strong>' + escHtmlFrente2(p.empregado_nome) + '</strong>, inscrito(a) no CPF sob o nº ' + escHtmlFrente2(p.empregado_doc || '____________________') + (p.cargo ? ', ocupante do cargo de ' + escHtmlFrente2(p.cargo) : '') + ', venho, por meio desta, comunicar meu <strong>pedido de demissão</strong> e a rescisão do meu contrato de trabalho' + (p.motivo ? ', por ' + escHtmlFrente2(String(p.motivo).replace(/\.$/, '')) : '') + '.',
            aviso,
            'Solicito o pagamento das verbas rescisórias e a entrega dos documentos da rescisão no prazo legal de até 10 (dez) dias contados do término do contrato (CLT, art. 477, § 6º). Agradeço a oportunidade e o período de trabalho na empresa.'
        ],
        fechamento: (p.cidade || 'Local') + ', ' + dataBRFrente2(p.data_carta) + '.\n\n\n___________________________________\n' + (p.empregado_nome || 'Empregado(a)') + '\n\n\nRecebido em ____/____/________\n\n___________________________________\n' + (p.empresa_nome || 'Empresa')
    };
}

// --- Leva 2 do hub (dez/2026): chaves, declarações e prestação de serviços ---
// --- Leva 3 do hub (dez/2026): autorizacao para atendimento medico de menor ---
function gerarAutorizacaoAtendimentoMedicoMenor(p) {
    var validade = '';
    if (p.validade_inicio && p.validade_fim) validade = ' no período de <strong>' + dataBRFrente2(p.validade_inicio) + '</strong> a <strong>' + dataBRFrente2(p.validade_fim) + '</strong>';
    else if (p.validade_inicio) validade = ' a partir de <strong>' + dataBRFrente2(p.validade_inicio) + '</strong>, até comunicação escrita em contrário';
    var paragrafos = [
        'Eu, <strong>' + escHtmlFrente2(p.responsavel_nome) + '</strong>, inscrito(a) no CPF sob o nº ' + escHtmlFrente2(p.responsavel_doc || '____________________') + ', na qualidade de responsável legal, <strong>AUTORIZO</strong> <strong>' + escHtmlFrente2(p.autorizado_nome) + '</strong>, inscrito(a) sob o documento nº ' + escHtmlFrente2(p.autorizado_doc || '____________________') + (p.autorizado_parentesco ? ', ' + escHtmlFrente2(p.autorizado_parentesco) + ' da criança/adolescente' : '') + ', a acompanhar <strong>' + escHtmlFrente2(p.menor_nome) + '</strong>' + (p.menor_nascimento ? ', nascido(a) em <strong>' + dataBRFrente2(p.menor_nascimento) + '</strong>' : '') + ', em consultas, exames e atendimentos de saúde' + validade + ', podendo prestar as informações necessárias ao atendimento e receber orientações da equipe de saúde.'
    ];
    if (p.plano_saude) paragrafos.push('<strong>Plano de saúde:</strong> ' + escHtmlFrente2(p.plano_saude) + '.');
    if (p.observacoes_saude) paragrafos.push('<strong>Informações de saúde relevantes:</strong> ' + escHtmlFrente2(p.observacoes_saude));
    paragrafos.push('Em caso de urgência ou emergência, a pessoa autorizada poderá consentir com os procedimentos necessários à preservação da vida e da saúde da criança/adolescente, devendo comunicar-me imediatamente pelo telefone <strong>' + escHtmlFrente2(p.telefones_contato || '____________________') + '</strong>. Fora de situação de urgência, procedimentos invasivos, cirurgias e internações dependem do meu consentimento prévio e específico.');
    if (p.responsavel2_nome) paragrafos.push('Assina também <strong>' + escHtmlFrente2(p.responsavel2_nome) + '</strong>, inscrito(a) no CPF sob o nº ' + escHtmlFrente2(p.responsavel2_doc || '____________________') + ', igualmente responsável legal, anuindo com esta autorização.');
    paragrafos.push('Esta autorização não transfere guarda nem poder familiar e pode ser revogada por mim a qualquer momento, mediante comunicação escrita.');
    return {
        saudacao: 'AUTORIZAÇÃO PARA ATENDIMENTO MÉDICO DE MENOR',
        corpo_paragrafos: paragrafos,
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.responsavel_nome || 'Responsável legal') + '\n(responsável legal)' + (p.telefones_contato ? '\nTelefones de contato: ' + p.telefones_contato : '')
    };
}

function gerarTermoEntregaChaves(p) {
    var dev = p.tipo_entrega === 'devolucao';
    var paragrafos = [
        'As partes abaixo assinadas, <strong>' + escHtmlFrente2(p.locador_nome) + '</strong>, inscrito(a) sob o CPF/CNPJ nº ' + escHtmlFrente2(p.locador_doc || '____________________') + ', doravante <strong>LOCADOR(A)</strong>, e <strong>' + escHtmlFrente2(p.locatario_nome) + '</strong>, inscrito(a) sob o CPF/CNPJ nº ' + escHtmlFrente2(p.locatario_doc || '____________________') + ', doravante <strong>LOCATÁRIO(A)</strong>, registram neste termo a <strong>' + (dev ? 'devolução' : 'entrega') + ' das chaves</strong> do imóvel situado em <strong>' + escHtmlFrente2(p.imovel_endereco) + '</strong>, realizada em <strong>' + dataBRFrente2(p.data_entrega) + '</strong>.',
        '<strong>Chaves e controles ' + (dev ? 'devolvidos' : 'entregues') + ':</strong> ' + escHtmlFrente2(p.chaves_descricao) + '.'
    ];
    var med = [];
    if (p.leitura_agua) med.push('água: ' + escHtmlFrente2(p.leitura_agua));
    if (p.leitura_luz) med.push('luz: ' + escHtmlFrente2(p.leitura_luz));
    if (med.length) paragrafos.push('<strong>Leitura dos medidores na data:</strong> ' + med.join('; ') + '.');
    if (p.observacoes) paragrafos.push('<strong>Observações:</strong> ' + escHtmlFrente2(p.observacoes));
    if (dev) {
        paragrafos.push('Com a devolução das chaves, o(a) LOCATÁRIO(A) entrega a posse do imóvel ao(à) LOCADOR(A), encerrando-se a ocupação, nos termos da Lei nº 8.245/1991. Eventuais danos além do desgaste do uso normal (art. 23, III) e débitos de consumo serão apurados conforme a vistoria de saída e as contas do período de ocupação.');
        if (p.quitacao === 'sim') paragrafos.push('O(A) LOCADOR(A) declara ter recebido os aluguéis vencidos até a data deste termo, dando quitação quanto a esses valores, ressalvados encargos e contas de consumo ainda não apurados.');
    } else {
        paragrafos.push('Com o recebimento das chaves, o(a) LOCATÁRIO(A) passa a deter a posse do imóvel para fins de moradia, comprometendo-se a devolvê-lo, ao fim da locação, no estado em que o recebeu, salvo as deteriorações decorrentes do uso normal (Lei nº 8.245/1991, art. 23, III), conforme a vistoria de entrada.');
    }
    return {
        saudacao: 'TERMO DE ENTREGA DE CHAVES',
        corpo_paragrafos: paragrafos,
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.locador_nome || 'Locador(a)') + ' (Locador(a))\n\n\n___________________________________\n' + (p.locatario_nome || 'Locatário(a)') + ' (Locatário(a))'
    };
}

function gerarDeclaracaoRendaAutonomo(p) {
    var fin = { banco: 'análise de crédito e comprovação de renda junto a instituição financeira', locacao: 'comprovação de renda para locação de imóvel', escola: 'comprovação de renda para fins escolares', orgao: 'comprovação de renda perante órgão público', outro: 'comprovação de renda' }[p.finalidade] || 'comprovação de renda';
    var paragrafos = [
        'Eu, <strong>' + escHtmlFrente2(p.declarante_nome) + '</strong>, inscrito(a) no CPF sob o nº ' + escHtmlFrente2(p.declarante_doc || '____________________') + (p.declarante_rg ? ', portador(a) do RG nº ' + escHtmlFrente2(p.declarante_rg) : '') + ', <strong>DECLARO</strong>, sob as penas da lei, que exerço a atividade de <strong>' + escHtmlFrente2(p.profissao) + '</strong>, na condição de trabalhador(a) autônomo(a), sem vínculo empregatício' + (p.desde_quando ? ', desde <strong>' + escHtmlFrente2(p.desde_quando) + '</strong>' : '') + '.'
    ];
    if (p.atividade_descricao) paragrafos.push('<strong>Atividade exercida:</strong> ' + escHtmlFrente2(p.atividade_descricao));
    paragrafos.push('Declaro, ainda, que minha renda média mensal decorrente dessa atividade é de aproximadamente <strong>' + brlFrente2(parseNumFrente2(p.renda_mensal)) + '</strong>, valor que pode variar conforme a demanda dos serviços prestados no mês.');
    paragrafos.push('A presente declaração é firmada para fins de <strong>' + fin + '</strong>' + (p.finalidade_detalhe ? ' (' + escHtmlFrente2(p.finalidade_detalhe) + ')' : '') + ', e estou ciente de que declarar informação falsa em documento pode configurar crime de falsidade ideológica (art. 299 do Código Penal), além de gerar responsabilidade civil pelos prejuízos causados.');
    return {
        saudacao: 'DECLARAÇÃO DE RENDA — AUTÔNOMO',
        corpo_paragrafos: paragrafos,
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.declarante_nome || 'Declarante') + '\nCPF: ' + (p.declarante_doc || '____________________')
    };
}

function gerarDeclaracaoComparecimento(p) {
    var horarios = '';
    if (p.hora_entrada && p.hora_saida) horarios = ', no período das <strong>' + escHtmlFrente2(p.hora_entrada) + '</strong> às <strong>' + escHtmlFrente2(p.hora_saida) + '</strong>';
    else if (p.hora_entrada) horarios = ', com chegada às <strong>' + escHtmlFrente2(p.hora_entrada) + '</strong>';
    else if (p.hora_saida) horarios = ', com saída às <strong>' + escHtmlFrente2(p.hora_saida) + '</strong>';
    return {
        saudacao: 'DECLARAÇÃO DE COMPARECIMENTO',
        corpo_paragrafos: [
            'Declaramos, para os devidos fins, que <strong>' + escHtmlFrente2(p.comparecente_nome) + '</strong>' + (p.comparecente_doc ? ', inscrito(a) no CPF sob o nº ' + escHtmlFrente2(p.comparecente_doc) : '') + ', compareceu a <strong>' + escHtmlFrente2(p.emitente_nome) + '</strong>' + (p.emitente_doc ? ' (CPF/CNPJ nº ' + escHtmlFrente2(p.emitente_doc) + ')' : '') + (p.local_comparecimento ? ', situado(a) em ' + escHtmlFrente2(p.local_comparecimento) : '') + ', no dia <strong>' + dataBRFrente2(p.data_comparecimento) + '</strong>' + horarios + ', em razão de <strong>' + escHtmlFrente2(p.motivo) + '</strong>.',
            'A presente declaração é emitida a pedido do(a) interessado(a), para comprovação do comparecimento acima registrado perante quem de direito.'
        ],
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.responsavel_nome || 'Responsável') + (p.responsavel_cargo ? '\n' + p.responsavel_cargo : '') + '\n' + (p.emitente_nome || '')
    };
}

function gerarDeclaracaoHipossuficiencia(p) {
    var fin = { justica: 'o pedido de gratuidade da justiça em processo judicial', defensoria: 'o atendimento pela Defensoria Pública', concurso: 'o pedido de isenção de taxa', outro: 'os fins a que se destina' }[p.finalidade] || 'os fins a que se destina';
    var qualificacao = '';
    if (p.estado_civil) qualificacao += ', ' + escHtmlFrente2(p.estado_civil);
    if (p.profissao) qualificacao += ', ' + escHtmlFrente2(p.profissao);
    var paragrafos = [
        'Eu, <strong>' + escHtmlFrente2(p.declarante_nome) + '</strong>' + qualificacao + ', inscrito(a) no CPF sob o nº ' + escHtmlFrente2(p.declarante_doc || '____________________') + (p.declarante_rg ? ' e no RG nº ' + escHtmlFrente2(p.declarante_rg) : '') + ', residente e domiciliado(a) em <strong>' + escHtmlFrente2(p.endereco) + '</strong>, <strong>DECLARO</strong>, sob as penas da lei, que não possuo condições financeiras de arcar com custas, despesas processuais e honorários sem prejuízo do meu próprio sustento e do sustento da minha família.'
    ];
    if (p.renda_familiar) paragrafos.push('Minha renda familiar mensal é de aproximadamente <strong>' + escHtmlFrente2(p.renda_familiar) + '</strong>, insuficiente para suportar os referidos encargos.');
    paragrafos.push('A presente declaração é firmada para fins de <strong>' + fin + '</strong>' + (p.processo_numero ? ', no processo nº <strong>' + escHtmlFrente2(p.processo_numero) + '</strong>' : '') + ', nos termos dos arts. 98 e 99 do Código de Processo Civil, que disciplinam a gratuidade da justiça antes tratada pela Lei nº 1.060/1950. Estou ciente de que a alegação de insuficiência pode ser impugnada e de que, comprovada a má-fé, poderei ser condenado(a) ao pagamento das despesas e de multa (CPC, art. 100, parágrafo único), além das sanções penais cabíveis.');
    return {
        saudacao: 'DECLARAÇÃO DE HIPOSSUFICIÊNCIA',
        corpo_paragrafos: paragrafos,
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.declarante_nome || 'Declarante') + '\nCPF: ' + (p.declarante_doc || '____________________')
    };
}

function gerarContratoPrestacaoServicos(p) {
    var aviso = parseInt(p.aviso_rescisao, 10);
    if (!aviso || aviso < 0) aviso = 15;
    var prazo = p.data_fim
        ? 'de <strong>' + dataBRFrente2(p.data_inicio) + '</strong> a <strong>' + dataBRFrente2(p.data_fim) + '</strong>'
        : 'a partir de <strong>' + dataBRFrente2(p.data_inicio) + '</strong>, por prazo indeterminado';
    return {
        saudacao: 'CONTRATO DE PRESTAÇÃO DE SERVIÇOS',
        corpo_paragrafos: [
            'Pelo presente instrumento particular, de um lado <strong>' + escHtmlFrente2(p.contratante_nome) + '</strong>, inscrito(a) sob o CPF/CNPJ nº ' + escHtmlFrente2(p.contratante_doc || '____________________') + (p.contratante_endereco ? ', com endereço em ' + escHtmlFrente2(p.contratante_endereco) : '') + ', doravante <strong>CONTRATANTE</strong>, e, de outro lado, <strong>' + escHtmlFrente2(p.prestador_nome) + '</strong>, inscrito(a) sob o CPF/CNPJ nº ' + escHtmlFrente2(p.prestador_doc || '____________________') + (p.prestador_endereco ? ', com endereço em ' + escHtmlFrente2(p.prestador_endereco) : '') + ', doravante <strong>PRESTADOR(A)</strong>, têm entre si justo e contratado o seguinte, nos termos dos arts. 593 a 609 do Código Civil:',
            '<strong>Cláusula 1ª — Do objeto.</strong> O(A) PRESTADOR(A) prestará ao(à) CONTRATANTE os seguintes serviços: ' + escHtmlFrente2(p.servico_descricao) + (p.local_execucao ? ' Os serviços serão executados ' + escHtmlFrente2(p.local_execucao) + '.' : ''),
            '<strong>Cláusula 2ª — Do prazo.</strong> Este contrato vigorará ' + prazo + ', podendo ser prorrogado por acordo escrito entre as partes, observado o limite de 4 (quatro) anos previsto no art. 598 do Código Civil.',
            '<strong>Cláusula 3ª — Do valor e do pagamento.</strong> Pelos serviços, o(a) CONTRATANTE pagará ao(à) PRESTADOR(A) o valor total de <strong>' + brlFrente2(parseNumFrente2(p.valor_total)) + '</strong>, da seguinte forma: ' + escHtmlFrente2(p.forma_pagamento) + '. O atraso no pagamento sujeitará o(a) CONTRATANTE a multa de 2% (dois por cento) e juros de mora de 1% (um por cento) ao mês sobre o valor em atraso.',
            '<strong>Cláusula 4ª — Das obrigações.</strong> O(A) PRESTADOR(A) executará os serviços com diligência e dentro dos prazos combinados, respondendo pela qualidade do que entregar. O(A) CONTRATANTE fornecerá as informações e os acessos necessários à execução e pagará nos prazos ajustados.',
            '<strong>Cláusula 5ª — Da autonomia.</strong> Os serviços serão prestados com autonomia técnica e de organização pelo(a) PRESTADOR(A), sem subordinação, sem horário fixo imposto e sem exclusividade, salvo ajuste escrito em contrário. As partes reconhecem que, se na prática houver subordinação, pessoalidade, habitualidade e remuneração típicas de emprego, a relação poderá ser reconhecida como vínculo empregatício pela Justiça do Trabalho, independentemente do nome dado a este contrato.',
            '<strong>Cláusula 6ª — Da rescisão.</strong> Qualquer das partes poderá rescindir este contrato mediante comunicação escrita com antecedência mínima de ' + aviso + ' dia(s), pagando-se os serviços já executados até a data da rescisão. O descumprimento de obrigação essencial autoriza a rescisão imediata pela parte prejudicada, sem prejuízo de indenização por perdas e danos.',
            '<strong>Cláusula 7ª — Disposições gerais.</strong> Alterações deste contrato só valem por escrito e assinadas pelas partes. Fica eleito o foro da comarca de ' + escHtmlFrente2(p.cidade) + ' para dirimir qualquer questão decorrente deste contrato.'
        ],
        fechamento: (p.cidade || 'Local') + ', ' + getTodaySimple() + '.\n\n\n___________________________________\n' + (p.contratante_nome || 'Contratante') + ' (Contratante)\n\n\n___________________________________\n' + (p.prestador_nome || 'Prestador(a)') + ' (Prestador(a))'
            + '\n\n\n___________________________________\nTestemunha 1: ____________________'
            + '\n\n\n___________________________________\nTestemunha 2: ____________________'
    };
}

async function gerarConsumoGenerico(p, tipo, slug) {
    // Prioridade: nome da academia digitado > entidade (vem do frontend via slugs.js brand) > empresa > loja > slug
    let empresa = (p.nome_academia || p.entidade || p.empresa || p.loja || '').trim();
    if (!empresa) {
        const raw = '-' + String(slug || '').toLowerCase() + '-';
        const BRANDS = [
            ['smart-fit', 'SMART FIT'], ['bluefit', 'BLUEFIT'], ['selfit', 'SELFIT'], ['bodytech', 'BODYTECH'],
            ['bio-ritmo', 'BIO RITMO'], ['just-fit', 'JUST FIT'], ['vivo', 'VIVO'], ['claro', 'CLARO'],
            ['tim', 'TIM'], ['oi', 'OI'], ['sky', 'SKY'], ['algar', 'ALGAR'], ['nubank', 'NUBANK'],
            ['itau', 'ITAÚ'], ['santander', 'SANTANDER'], ['bradesco', 'BRADESCO'], ['caixa', 'CAIXA'],
            ['banco-do-brasil', 'BANCO DO BRASIL'], ['enel', 'ENEL'], ['light', 'LIGHT'], ['cemig', 'CEMIG'],
            ['cpfl', 'CPFL'], ['coelba', 'COELBA'], ['sabesp', 'SABESP'], ['copasa', 'COPASA']
        ];
        for (const [k, v] of BRANDS) { if (raw.includes('-' + k + '-')) { empresa = v; break; } }
    }
    const temEmpresa = !!empresa;

    const MOTIVO_LABEL = {
        nao_entregue: 'produto/serviço não entregue', produto_nao_entregue: 'produto/serviço não entregue',
        atraso: 'atraso na entrega', produto_errado: 'produto errado', produto_defeituoso: 'produto ou serviço com defeito',
        arrependimento: 'direito de arrependimento', cobranca_indevida: 'cobrança indevida',
        negativacao: 'negativação indevida', descumprimento: 'descumprimento de acordo/contrato', outro: 'reclamação de consumo'
    };
    const categoria = MOTIVO_LABEL[(p.motivo || '').trim()] || (p.motivo || '').trim();
    const relato = [p.itens, p.descricao, p.observacoes].map(x => (x || '').trim()).filter(Boolean).join(' ') || categoria;
    const fallbackMotivo = `Venho expor a seguinte situação: ${relato || '________________________________________'}.`;

    let paragrafoMotivo = fallbackMotivo;
    let aiOk = !relato;
    if (relato) {
        const systemPrompt = `Você é advogado especialista em direito do consumidor brasileiro (Código de Defesa do Consumidor - CDC). O consumidor descreve um problema com as próprias palavras, podendo conter erros de português ou linguagem informal.
Sua tarefa: INTERPRETAR o relato e REDIGIR DO ZERO um único parágrafo formal em português jurídico, com as SUAS palavras — NÃO copie nem parafraseie o texto do consumidor literalmente; corrija a linguagem e organize os fatos.
REGRAS OBRIGATÓRIAS: (1) Baseie-se EXCLUSIVAMENTE nos fatos relatados; NÃO invente fatos, datas, valores, produtos, números ou circunstâncias que não foram informados. (2) Só cite número de artigo do CDC se tiver certeza de que existe e se aplica; na dúvida, refira-se de forma genérica ("conforme o Código de Defesa do Consumidor", "boa-fé objetiva e direito à informação") SEM inventar número. (3) Se o relato pedir cancelamento/rescisão/estorno/correção, DECLARE esse pedido de forma clara e direta (ex.: "solicito o cancelamento/rescisão imediata do contrato e a cessação de cobranças futuras") — isso é diferente de "prometer resultado": você NÃO deve afirmar que a empresa vai aceitar ou que o resultado é garantido, só formalizar a exigência do consumidor com clareza, sem linguagem vaga como "requer-se a análise/avaliação de condições". (4) Se o relato for vago, fundamente de forma conservadora sem fabricar detalhes. (5) Refira-se ao fornecedor pelo nome APENAS se informado; se constar "não informado", use termos genéricos ("o fornecedor", "a empresa") e NÃO invente nem repita um nome. (6) Escreva SEMPRE em primeira pessoa, como se fosse o próprio consumidor falando (ex.: "Eu solicito...", "Venho requerer..."); NUNCA se refira ao consumidor em terceira pessoa — nunca escreva "o consumidor requer/solicita/descreve". Devolva só o parágrafo, sem saudação nem frases de abertura/encerramento. Tom formal, técnico, jurídico.`;
        const userPrompt = `Empresa/fornecedor: ${temEmpresa ? empresa : 'não informado'}\nCategoria da reclamação: ${categoria || 'reclamação de consumo'}\nRelato do consumidor (interprete e reescreva formalmente, NÃO copie): "${relato}"\nContrato/pedido: ${p.contrato || p.pedido || 'não informado'}`;
        const r = await gerarTextoIA(systemPrompt, userPrompt, fallbackMotivo);
        paragrafoMotivo = r.text;
        aiOk = r.ok;
    }

    let paragrafos = [];

    // Parágrafo 1: Qualificação + direcionamento à empresa específica
    const destinatario = temEmpresa ? empresa : 'esta empresa';
    paragrafos.push(`Eu, ${p.nome || '____________________'}, portador(a) do CPF nº ${p.cpf || '___________'}, venho por meio deste documento formalizar notificação e requerimento extrajudicial em face de ${destinatario}.`);

    // Parágrafo 2: Vinculação contratual (mais direto, sem "contrato/pedido/instalação")
    // Só mostra se tiver contrato/pedido real (não só cidade/UF)
    const identificador = p.contrato || p.pedido;
    const pareceCidade = identificador && /^[A-ZÀ-Ú][a-zà-ú]+(\s+[A-ZÀ-Ú][a-zà-ú]+)*\s*\/\s*[A-Z]{2}$/.test(identificador.trim());
    if (identificador && !pareceCidade) {
        paragrafos.push(`Sou titular do vínculo identificado como "${identificador}", firmado com ${destinatario}.`);
    }

    // Parágrafo 3: Motivo (argumentação)
    paragrafos.push(paragrafoMotivo);

    // Parágrafo 4: Pedido final mais direto e assertivo
    paragrafos.push(`Com base no exposto e amparado pelo Código de Defesa do Consumidor (Lei 8.078/1990), exijo a resolução imediata desta solicitação. Caso não haja solução pacífica no prazo razoável, adotarei as medidas cabíveis, incluindo reclamação junto aos órgãos de defesa do consumidor (PROCON, Consumidor.gov) e o ajuizamento de ação judicial para reparação de danos.`);

    // Saudação: com unidade informada (Bluefit), endereça a unidade específica
    const unidade = (p.unidade || '').trim();
    const saudacaoEmpresa = (unidade && empresa.toLowerCase() === 'bluefit')
        ? `À empresa ${empresa} — Unidade ${unidade}`
        : (temEmpresa ? `À empresa ${empresa}` : 'Ao Fornecedor');

    return {
        aiOk: aiOk,
        doc: {
            saudacao: `${saudacaoEmpresa} - A/C Setor de Atendimento ao Cliente e Jurídico`,
            corpo_paragrafos: paragrafos
        }
    };
}

// --- SEGURANÇA: verificação de pedido aprovado (dez/2026) ---
// Comparação em tempo constante via hash (não vaza o tamanho do segredo).
function safeEqualHash(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

// O webhook (api/mp-webhook.js) chama este endpoint com o header
// x-internal-secret = INTERNAL_FUNCTION_SECRET (ou SERVICE_ROLE_KEY quando
// aquele não está configurado). Aceita exatamente o mesmo segredo aqui.
function hasInternalSecret(event) {
    const h = (event && event.headers) || {};
    const sent = h['x-internal-secret'] || h['X-Internal-Secret'] || '';
    const secret = process.env.INTERNAL_FUNCTION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!sent || !secret) return false;
    return safeEqualHash(sent, secret);
}

// Verifica no Supabase / Mercado Pago se o pedido foi APROVADO.
// 1) checkout_intents.payload._payment_status === 'approved' (o webhook
//    grava isso em todo evento do MP); 2) _payment_id consultado direto na
//    API do MP; 3) busca por external_reference na API do MP (cobre a
//    corrida em que o webhook ainda não processou o evento de aprovação).
async function pedidoAprovado(ordId) {
    if (!ordId) return false;
    try {
        const { data: intent } = await supabase.from('checkout_intents').select('payload').eq('order_id', ordId).maybeSingle();
        const pay = intent && intent.payload;
        if (pay && pay._payment_status === 'approved') return true;
        const mpToken = process.env.MP_ACCESS_TOKEN || '';
        if (!mpToken) return false;
        const pid = pay && pay._payment_id;
        if (pid) {
            try {
                const r = await fetch('https://api.mercadopago.com/v1/payments/' + encodeURIComponent(pid), { headers: { Authorization: 'Bearer ' + mpToken } });
                if (r.ok) { const j = await r.json(); if (j && j.status === 'approved') return true; }
            } catch (e) { /* segue para a busca por external_reference */ }
        }
        try {
            const url = 'https://api.mercadopago.com/v1/payments/search?external_reference=' + encodeURIComponent(ordId) + '&limit=5&sort=date_created&criteria=desc';
            const r = await fetch(url, { headers: { Authorization: 'Bearer ' + mpToken } });
            if (r.ok) {
                const j = await r.json();
                const results = Array.isArray(j.results) ? j.results : [];
                if (results.some(function (it) { return it && it.status === 'approved'; })) return true;
            }
        } catch (e) { /* não aprovado */ }
    } catch (e) {
        console.warn('[generate-doc] pedidoAprovado falhou:', e.message);
    }
    return false;
}

// --- HANDLER PRINCIPAL ---
exports.handler = async function(event) {
    try {
        const { payload, preview, slug, order_id } = JSON.parse(event.body || '{}');
        const p = sanitizePayload(payload);

        const ordId = order_id || p.order_id || p.orderId || null;

        // --- ACESSO DE TESTE (ADMIN) ---
        // Pedido admin não é salvo em `generations` (não vira registro de venda
        // nem documento recuperável por order_id sem a sessão admin).
        let isAdmin = false;
        try { const _admin = require('./_admin'); isAdmin = !!(_admin && _admin.isAdminRequest(event)); } catch (e) { /* segue o fluxo normal */ }

        // --- RATE LIMIT DA PRÉVIA (dez/2026) ---
        // Só na prévia gratuita (preview=true). Admin passa livre (testes do
        // Diego) e a geração final também (webhook/success não usam preview).
        if (preview && !isAdmin) {
            if (!(await checkPreviewRateLimit(getClientIp(event)))) {
                return { statusCode: 429, headers: { 'Retry-After': '60' }, body: JSON.stringify({ error: 'Muitas tentativas seguidas. Aguarde 1 minuto e tente de novo.', body: 'Muitas tentativas seguidas. Aguarde 1 minuto e tente de novo.' }) };
            }
        }


        // --- SEGURANÇA (dez/2026): geração final (preview=false) só com
        // pedido APROVADO, chamada interna (webhook) ou sessão admin válida.
        // Antes, um POST direto com preview:false e qualquer order_id inventado
        // gerava o documento e o cacheava — contornava o pagamento.
        // A prévia (preview=true) continua gratuita, como sempre.
        // O cache hit abaixo continua valendo: order_id é UUID aleatório e o
        // documento cacheado só existe se o webhook já o gerou após aprovar.
        const hasSecret = hasInternalSecret(event);
        // Só calcula a aprovação quando é geração final (preview=false).
        let autorizadoFinal = !!preview;
        if (!preview) {
            autorizadoFinal = isAdmin || hasSecret || await pedidoAprovado(ordId);
        }

        // --- CACHE LOOKUP: busca doc já gerado pelo webhook ---
        if (ordId && !preview) {
            const { data: cached } = await supabase
                .from('generations')
                .select('output_json, input_json')
                .eq('order_id', ordId)
                .limit(1);
            if (cached && cached.length) {
                return { statusCode: 200, body: JSON.stringify({ output: cached[0].output_json, input_json: cached[0].input_json, cached: true }) };
            }

            // BLOQUEIO: geração final (preview=false) só com ghost fields + lookup checkout_intents
            // NÃO deve gerar doc - o checkout_intents tem o payload ANTES do pagamento.
            // O success.html envia payload completo do localStorage; o docReady() do polling manda só order_id.
            // (A negação em si fica no GATE abaixo, que verifica a aprovação;
            // aqui só cai fora o caso sem dados E sem autorização.)
            const FIELDS_FANTASMA = ['order_id', 'orderId', 'ultima_tentativa', 'slug'];
            const temFieldsReais = p && Object.keys(p).some(k => !FIELDS_FANTASMA.includes(k) && p[k]);
            if (!temFieldsReais && !preview && !autorizadoFinal) {
                // Geração final sem dados reais = polling ou acesso direto sem pagar
                // NÃO busca em checkout_intents (payload pré-pagamento)
                return { statusCode: 200, body: JSON.stringify({
                    output: null,
                    ai_pendente: true,
                    motivo: 'pagamento_nao_confirmado'
                }) };
            }
            // Preview (preview=true) ou payload completo: pode tentar lookup em checkout_intents para recovery
            if (!temFieldsReais && preview) {
                try {
                    const { data: intent } = await supabase
                        .from('checkout_intents')
                        .select('payload')
                        .eq('order_id', ordId)
                        .maybeSingle();
                    if (intent && intent.payload && Object.keys(intent.payload).some(k => !FIELDS_FANTASMA.includes(k))) {
                        Object.assign(p, intent.payload);
                        p.order_id = ordId;
                    } else {
                        return { statusCode: 200, body: JSON.stringify({
                            output: null,
                            ai_pendente: true,
                            motivo: 'payload_incompleto'
                        }) };
                    }
                } catch (e) {
                    console.warn('[generate-doc] lookup checkout_intents falhou:', e.message);
                    return { statusCode: 200, body: JSON.stringify({
                        output: null,
                        ai_pendente: true,
                        motivo: 'lookup_falhou'
                    }) };
                }
            }
        }

        // --- GATE DE PAGAMENTO (dez/2026): geração final sem autorização
        // não prossegue. Vale para: POST direto sem pagar, success.html sem
        // order_id, recuperar.html sem cache e sem aprovação.
        // O webhook passa (x-internal-secret), o admin passa (sessão válida) e
        // o comprador passa (pedido aprovado). A prévia (preview=true) não
        // entra aqui e continua gratuita.
        if (!preview) {
            if (!autorizadoFinal) {
                return { statusCode: 200, body: JSON.stringify({ output: null, ai_pendente: true, motivo: 'pagamento_nao_confirmado' }) };
            }
            // Pedido autorizado mas payload vazio (ex.: localStorage perdido ou
            // recuperar.html sem cache): carrega o payload do checkout_intents.
            // Assim a geração final usa sempre o payload do pedido — e o cache
            // (ordId) garante UMA única versão do parágrafo de IA por pedido:
            // quem gerar primeiro cacheia; os demais recebem o cache.
            const FIELDS_FANTASMA2 = ['order_id', 'orderId', 'ultima_tentativa', 'slug'];
            const temDados = p && Object.keys(p).some(k => !FIELDS_FANTASMA2.includes(k) && p[k]);
            if (!temDados) {
                if (!ordId) {
                    return { statusCode: 200, body: JSON.stringify({ output: null, ai_pendente: true, motivo: 'pagamento_nao_confirmado' }) };
                }
                try {
                    const { data: intent2 } = await supabase.from('checkout_intents').select('payload').eq('order_id', ordId).maybeSingle();
                    if (intent2 && intent2.payload && Object.keys(intent2.payload).some(k => !FIELDS_FANTASMA2.includes(k))) {
                        Object.assign(p, intent2.payload);
                        p.order_id = ordId;
                    } else {
                        return { statusCode: 200, body: JSON.stringify({ output: null, ai_pendente: true, motivo: 'payload_incompleto' }) };
                    }
                } catch (e) {
                    console.warn('[generate-doc] lookup checkout_intents (final) falhou:', e.message);
                    return { statusCode: 200, body: JSON.stringify({ output: null, ai_pendente: true, motivo: 'lookup_falhou' }) };
                }
            }
        }

        // Detecta tipo pelo slug / payload — lógica do generate-doc original
        const payloadStr = JSON.stringify(p || {}).toLowerCase();
        const effectiveSlug = String(slug || p.slug || '').toLowerCase();
        let tipo = 'consumo_generico';
        if (effectiveSlug.includes('autorizacao-atendimento-medico-menor')) {
            tipo = 'autorizacao-atendimento-medico-menor';
        } else if (effectiveSlug.includes('termo-entrega-chaves')) {
            tipo = 'termo-entrega-chaves';
        } else if (effectiveSlug.includes('declaracao-renda-autonomo')) {
            tipo = 'declaracao-renda-autonomo';
        } else if (effectiveSlug.includes('declaracao-comparecimento')) {
            tipo = 'declaracao-comparecimento';
        } else if (effectiveSlug.includes('declaracao-hipossuficiencia')) {
            tipo = 'declaracao-hipossuficiencia';
        } else if (effectiveSlug.includes('contrato-prestacao-servicos')) {
            tipo = 'contrato-prestacao-servicos';
        } else if (effectiveSlug.includes('acordo-confissao-divida')) {
            tipo = 'acordo-confissao-divida';
        } else if (effectiveSlug.includes('autorizacao-passeio-escolar')) {
            tipo = 'autorizacao-passeio-escolar';
        } else if (effectiveSlug.includes('autorizacao-retirada-crianca-escola')) {
            tipo = 'autorizacao-retirada-crianca-escola';
        } else if (effectiveSlug.includes('termo-vistoria-imovel')) {
            tipo = 'termo-vistoria-imovel';
        } else if (effectiveSlug.includes('pedido-demissao')) {
            tipo = 'pedido-demissao';
        } else if (effectiveSlug.includes('viagem') || payloadStr.includes('menor_nome') || p.menor_nome) {
            tipo = 'autorizacao_viagem';
        } else if (effectiveSlug.includes('multa') || p.placa || p.cnh || p.auto_infracao) {
            tipo = 'multa';
        } else if (effectiveSlug.includes('reembolso-cancelamento-passagem') || effectiveSlug.includes('voo')) {
            tipo = 'reembolso_passagem';
        } else if (effectiveSlug.includes('notificacao-extrajudicial') || effectiveSlug.includes('cobranca') || p.nome_credor || p.chave_pix) {
            tipo = 'notificacao_extrajudicial';
        } else if (effectiveSlug.includes('recibo') || p.recebedor_nome || p.pagador_nome) {
            tipo = 'recibo';
        } else if (effectiveSlug.includes('procuracao') || p.outorgante_nome || p.outorgado_nome) {
            tipo = 'procuracao';
        } else if (effectiveSlug.includes('distrato') || p.parte_a_nome || p.parte_b_nome) {
            tipo = 'distrato';
        } else if (effectiveSlug.includes('contrato-locacao') || effectiveSlug.includes('locacao') || p.locador_nome || p.locatario_nome) {
            tipo = 'locacao';
        } else if (effectiveSlug.includes('declaracao-residencia') || p.declarante_nome) {
            tipo = 'declaracao_residencia';
        } else {
            tipo = 'consumo_generico';
        }

        // --- GERAÇÃO DO TEXTO ---
        let output = { saudacao: "", corpo_paragrafos: [] };
        let aiOk = true; // viagem, reembolso e notificação extrajudicial não usam IA, sempre "ok"

        if (tipo === 'autorizacao_viagem') {
            output = gerarViagem(p);
        } else if (tipo === 'multa') {
            const r = await gerarMulta(p);
            output = r.doc;
            aiOk = r.aiOk;
        } else if (tipo === 'reembolso_passagem') {
            output = gerarReembolsoPassagem(p);
        } else if (tipo === 'notificacao_extrajudicial') {
            output = gerarNotificacaoExtrajudicial(p);
        } else if (tipo === 'recibo') {
            output = gerarRecibo(p);
        } else if (tipo === 'procuracao') {
            output = gerarProcuracao(p);
        } else if (tipo === 'distrato') {
            output = gerarDistrato(p);
        } else if (tipo === 'locacao') {
            output = gerarLocacao(p);
        } else if (tipo === 'declaracao_residencia') {
            output = gerarDeclaracaoResidencia(p);
        } else if (tipo === 'acordo-confissao-divida') {
            output = gerarAcordoConfissaoDivida(p);
        } else if (tipo === 'autorizacao-passeio-escolar') {
            output = gerarAutorizacaoPasseioEscolar(p);
        } else if (tipo === 'autorizacao-retirada-crianca-escola') {
            output = gerarAutorizacaoRetiradaCriancaEscola(p);
        } else if (tipo === 'termo-vistoria-imovel') {
            output = gerarTermoVistoriaImovel(p);
        } else if (tipo === 'pedido-demissao') {
            output = gerarPedidoDemissao(p);
        } else if (tipo === 'autorizacao-atendimento-medico-menor') {
            output = gerarAutorizacaoAtendimentoMedicoMenor(p);
        } else if (tipo === 'termo-entrega-chaves') {
            output = gerarTermoEntregaChaves(p);
        } else if (tipo === 'declaracao-renda-autonomo') {
            output = gerarDeclaracaoRendaAutonomo(p);
        } else if (tipo === 'declaracao-comparecimento') {
            output = gerarDeclaracaoComparecimento(p);
        } else if (tipo === 'declaracao-hipossuficiencia') {
            output = gerarDeclaracaoHipossuficiencia(p);
        } else if (tipo === 'contrato-prestacao-servicos') {
            output = gerarContratoPrestacaoServicos(p);
        } else {
            const r = await gerarConsumoGenerico(p, tipo, slug);
            output = r.doc;
            aiOk = r.aiOk;
        }

        // --- FECHAMENTO E ASSINATURAS ---
        if (tipo === 'autorizacao_viagem') {
            const espacoForcado = '\n \n \n \n';
            const cidadeData = `${espacoForcado}${p.cidade_uf_emissao || 'Local'}, ${getTodaySimple()}.`;

            let assinaturas = `\n\n\n\n\n__________________________________________________\n${p.resp1_nome || 'Responsável'}`;
            if (p.resp1_cpf) assinaturas += `\nCPF: ${p.resp1_cpf}`;
            assinaturas += `\n(Assinatura com Firma Reconhecida)`;

            if (p.dois_resps && p.resp2_nome) {
                assinaturas += `\n\n\n\n\n__________________________________________________\n${p.resp2_nome || 'Segundo Responsável'}`;
                if (p.resp2_cpf) assinaturas += `\nCPF: ${p.resp2_cpf}`;
                assinaturas += `\n(Assinatura com Firma Reconhecida)`;
            }
            output.fechamento = `${cidadeData}${assinaturas}`;

        } else if (tipo === 'notificacao_extrajudicial') {
            // Fechamento específico: cidade do credor + data atual + assinatura do notificante (centralizada)
            const espacoForcado = '\n \n \n \n';
            const dataFormatada = getTodayFormatted();
            const cidadeData = `${espacoForcado}Feito em ${p.cidade_credor || 'Local'}, ${dataFormatada}.`;
            const docCredor = formatarDoc(p.documento_credor);
            const assinatura = `\n\n\n\n\n______________________________\n${p.nome_credor || 'Assinatura'}${docCredor ? '\nCPF/CNPJ: ' + docCredor : ''}\nNotificante`;
            output.fechamento = `${cidadeData}${assinatura}`;

        } else if (tipo === 'recibo') {
            const espacoForcado = '\n \n \n \n';
            const dataPagamento = formatarDataExtenso(p.data_pagamento) || getTodaySimple();
            const cidadeData = `${espacoForcado}${p.cidade || 'Local'}, ${dataPagamento}.`;
            const docRecebedor = formatarDoc(p.recebedor_doc);
            const assinatura = `\n\n\n\n\n__________________________________________________\n${p.recebedor_nome || 'Recebedor'}${docRecebedor ? '\nCPF/CNPJ: ' + docRecebedor : ''}\n(Recebedor)`;
            output.fechamento = `${cidadeData}${assinatura}`;

        } else if (tipo === 'procuracao') {
            const espacoForcado = '\n \n \n \n';
            const cidadeData = `${espacoForcado}${p.cidade || 'Local'}, ${getTodaySimple()}.`;
            const docOutorgante = formatarDoc(p.outorgante_doc);
            const assinatura = `\n\n\n\n\n__________________________________________________\n${p.outorgante_nome || 'Outorgante'}${docOutorgante ? '\nCPF/CNPJ: ' + docOutorgante : ''}\n(Outorgante)`;
            output.fechamento = `${cidadeData}${assinatura}`;

        } else if (tipo === 'distrato') {
            const espacoForcado = '\n \n \n \n';
            const cidadeData = `${espacoForcado}${p.cidade || 'Local'}, ${getTodaySimple()}.`;
            const docA = formatarDoc(p.parte_a_doc);
            const docB = formatarDoc(p.parte_b_doc);
            const assinatura = `\n\n\n\n\n__________________________________________________\n${p.parte_a_nome || 'Parte A'}${docA ? '\nCPF/CNPJ: ' + docA : ''}${p.parte_a_nome ? '\nParte A' : ''}\n\n\n\n\n__________________________________________________\n${p.parte_b_nome || 'Parte B'}${docB ? '\nCPF/CNPJ: ' + docB : ''}${p.parte_b_nome ? '\nParte B' : ''}\n\n\nTestemunhas:\n\n\n__________________________________________________\nNome: ____________________\nCPF: ____________________\n\n\n__________________________________________________\nNome: ____________________\nCPF: ____________________`;
            output.fechamento = `${cidadeData}${assinatura}`;

        } else if (tipo === 'locacao') {
            const espacoForcado = '\n \n \n \n';
            const cidadeData = `${espacoForcado}${p.cidade || 'Local'}, ${getTodaySimple()}.`;
            const docLocador = formatarDoc(p.locador_doc);
            const docLocatario = formatarDoc(p.locatario_doc);
            let assinatura = `\n\n\n\n\n__________________________________________________\n${p.locador_nome || 'Locador'}${docLocador ? '\nCPF/CNPJ: ' + docLocador : ''}\n(LOCADOR)`;
            assinatura += `\n\n\n\n\n__________________________________________________\n${p.locatario_nome || 'Locatário'}${docLocatario ? '\nCPF/CNPJ: ' + docLocatario : ''}\n(LOCATÁRIO)`;
            if (p.fiador_nome) {
                const docFiador = formatarDoc(p.fiador_doc);
                assinatura += `\n\n\n\n\n__________________________________________________\n${p.fiador_nome}${docFiador ? '\nCPF: ' + docFiador : ''}\n(FIADOR)`;
            }
            assinatura += `\n\n\nTestemunhas:\n\n\n__________________________________________________\nNome: ____________________\nCPF: ____________________\n\n\n__________________________________________________\nNome: ____________________\nCPF: ____________________`;
            output.fechamento = `${cidadeData}${assinatura}`;

        } else if (tipo === 'declaracao_residencia') {
            const espacoForcado = '\n \n \n \n';
            const cidadeData = `${espacoForcado}${p.cidade || 'Local'}, ${getTodaySimple()}.`;
            const docDeclarante = formatarDoc(p.declarante_doc);
            const assinatura = `\n\n\n\n\n__________________________________________________\n${p.declarante_nome || 'Declarante'}${docDeclarante ? '\nCPF: ' + docDeclarante : ''}\n(Declarante)`;
            output.fechamento = `${cidadeData}${assinatura}`;

        } else if (output.fechamento) {
            // Templates frente 2 / leva 2 ja trazem o fechamento proprio
            // (cidade, data e assinaturas das partes) — nao sobrescrever.
        } else {
            const cidade = p.cidade_uf || p.cidade || 'Local';
            const espacoForcado = '\n \n \n \n';
            const cidadeData = `${espacoForcado}${cidade}, ${getTodaySimple()}.`;
            const assinatura = `\n\n\n\n\n__________________________________________________\n${p.nome || 'Assinatura'}\nCPF: ${p.cpf || '___________'}`;
            output.fechamento = `${cidadeData}${assinatura}`;
        }

        // --- SALVAR NO SUPABASE ---
        const ultimaTentativa = !!p.ultima_tentativa;
        const podeCachear = ordId && (!preview) && (aiOk || ultimaTentativa) && !isAdmin;

        if (podeCachear) {
            await supabase.from('generations').upsert({
                order_id: ordId,
                slug: p.slug || slug || '',
                input_json: p,
                output_json: output
            }, { onConflict: 'order_id' });
        }

        // Retorna a estrutura exata que o frontend espera!
        return { statusCode: 200, body: JSON.stringify({ output, input_json: p, cached: false, ai_pendente: !aiOk && !ultimaTentativa }) };

    } catch (e) {
        console.error('Erro Função:', e.message);
        return { statusCode: 500, body: 'Erro interno ao gerar documento.' };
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
