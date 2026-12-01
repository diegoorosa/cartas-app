
        // ========== FUNÇÕES UTILITÁRIAS ==========
        function scrollToForm(e) {
            e.preventDefault();
            const formArea = document.getElementById('formArea');
            if (formArea) { formArea.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
        }

        function maskCPF(v) {
            v = (v || '').replace(/\D/g, '').slice(0, 11);
            v = v.replace(/(\d{3})(\d)/, '$1.$2');
            v = v.replace(/(\d{3})(\d)/, '$1.$2');
            v = v.replace(/(\d{3})(\d{1,2})$/, '$1-$2');
            return v;
        }

        function isValidCPF(cpf) {
            var s = (cpf || '').replace(/\D/g, '');
            if (s.length !== 11) return false;
            if (/^(\d)\1{10}$/.test(s)) return false;
            var i, sum = 0, rest;
            for (i = 1; i <= 9; i++) sum += parseInt(s.substring(i - 1, i)) * (11 - i);
            rest = (sum * 10) % 11;
            if (rest === 10 || rest === 11) rest = 0;
            if (rest !== parseInt(s.substring(9, 10))) return false;
            sum = 0;
            for (i = 1; i <= 10; i++) sum += parseInt(s.substring(i - 1, i)) * (12 - i);
            rest = (sum * 10) % 11;
            if (rest === 10 || rest === 11) rest = 0;
            if (rest !== parseInt(s.substring(10, 11))) return false;
            return true;
        }

        function mascaraTelefone(input) {
            var v = input.value.replace(/\D/g, "");
            v = v.replace(/^(\d\d)(\d)/g, "($1) $2");
            v = v.replace(/(\d{5})(\d)/, "$1-$2");
            input.value = v.substring(0, 15);
        }

        function formatDateBR(dateVal) {
            if (!dateVal) return '';
            if (dateVal.includes('/')) return dateVal;
            const parts = dateVal.split('-');
            if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
            return dateVal;
        }

        function dateToISO(s) {
            if (!s) return '';
            if (s.includes('-')) return s;
            var d = s.substr(0, 2), m = s.substr(3, 2), y = s.substr(6, 4);
            return y + '-' + m + '-' + d;
        }

        function isValidDateBR(s) {
            if (!/^\d{2}\/\d{2}\/\d{4}$/.test(s || '')) return false;
            var d = parseInt(s.substr(0, 2), 10),
                m = parseInt(s.substr(3, 2), 10),
                y = parseInt(s.substr(6, 4), 10);
            if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
            var md = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
            if (d > md[m - 1]) return false;
            return true;
        }

        // ========== CONTROLES VISUAIS ==========
        function updateViagem(val) {
            var sel = document.getElementById('viagem_tipo');
            if (sel) {
                sel.value = val;
                var aviso = document.getElementById('viagem_tipo_aviso');
                if (aviso) {
                    if (val === 'internacional') {
                        aviso.textContent = 'Para viagens internacionais, além da autorização, costumam ser exigidos passaporte válido (ou RG para alguns países) e, em certos casos, documentos adicionais. Sempre confirme com a Polícia Federal, a companhia aérea e o consulado do país de destino.';
                    } else {
                        aviso.textContent = 'Para viagens nacionais, verifique também as regras da companhia aérea/rodoviária e tenha em mãos os documentos originais do menor e dos responsáveis.';
                    }
                }
            }
            // Mostra no passo 3 só a regra de assinaturas do tipo de viagem escolhido
            var hn = document.getElementById('hint_nacional');
            var hi = document.getElementById('hint_internacional');
            if (hn && hi) {
                var isInter = (val === 'internacional');
                hn.style.display = isInter ? 'none' : 'inline';
                hi.style.display = isInter ? 'inline' : 'none';
            }
        }

        function updateAcompVisibility(val) {
            var sel = document.getElementById('acompanhante_tipo');
            if (sel) sel.value = val;
            var box = document.getElementById('acompanhanteBox');
            if (box) {
                if (val === 'terceiro' || val === 'outro_responsavel') {
                    box.style.display = 'block';
                } else {
                    box.style.display = 'none';
                }
            }
        }

        // Disparado só no clique real do usuário no passo 2 (NÃO no load/restore, pra
        // não sobrescrever uma escolha salva de 1 responsável em caso de pai único).
        // Sugere o nº de assinaturas conforme a Resolução CNJ 295/2019; mudável no passo 3.
        function onAcompChange(val) {
            updateAcompVisibility(val);
            var tipo = (document.getElementById('viagem_tipo') || {}).value || 'nacional';
            // Nacional: basta 1 dos pais em qualquer caso.
            // Internacional: com um dos pais -> o outro assina (1); com terceiro/sozinho -> ambos (2).
            var sugereDois = (tipo === 'internacional') && (val === 'terceiro' || val === 'desacompanhado');
            if (sugereDois) {
                var dois = document.getElementById('dois_resps_visual');
                if (dois) { dois.checked = true; toggleResps(2); }
            } else {
                var um = document.getElementById('um_resp');
                if (um) { um.checked = true; toggleResps(1); }
            }
        }

        function toggleResps(num) {
            var check = document.getElementById('dois_resps');
            var box = document.getElementById('resp2Box');
            if (num == 2) {
                if (check) check.checked = true;
                if (box) box.style.display = 'block';
            } else {
                if (check) check.checked = false;
                if (box) box.style.display = 'none';
            }
        }

        // ========== AUTOSAVE E RESTORE ==========
        var ids = ['menor_nome', 'menor_nascimento', 'menor_doc', 'viagem_tipo', 'destino', 'data_ida', 'data_volta', 'acompanhante_tipo', 'acomp_nome', 'acomp_cpf', 'acomp_parentesco', 'resp1_nome', 'resp1_cpf', 'resp1_parentesco', 'dois_resps', 'resp2_nome', 'resp2_cpf', 'resp2_parentesco', 'cidade_uf_emissao', 'email', 'telefone'];
        var SAVE_KEY = 'viagem_form_v4';

        function saveForm() {
            var o = {};
            for (var i = 0; i < ids.length; i++) {
                var el = document.getElementById(ids[i]);
                if (!el) continue;
                if (el.type === 'checkbox') o[ids[i]] = el.checked;
                else o[ids[i]] = el.value;
            }
            localStorage.setItem(SAVE_KEY, JSON.stringify(o));
        }

        function loadForm() {
            try {
                var o = JSON.parse(localStorage.getItem(SAVE_KEY) || '{}');
                for (var k in o) {
                    var el = document.getElementById(k);
                    if (!el) continue;
                    if (el.type === 'checkbox') { el.checked = !!o[k]; }
                    else if (el.type === 'date') { el.value = dateToISO(o[k]); }
                    else { el.value = o[k]; }
                }

                setTimeout(() => {
                    var vTipo = document.getElementById('viagem_tipo').value;
                    if (vTipo === 'internacional') document.getElementById('v_internacional').checked = true;
                    updateViagem(vTipo);

                    var aTipo = document.getElementById('acompanhante_tipo').value;
                    if (aTipo === 'outro_responsavel') document.getElementById('opt_resp').checked = true;
                    if (aTipo === 'terceiro') document.getElementById('opt_terceiro').checked = true;
                    if (aTipo === 'desacompanhado') document.getElementById('opt_sozinho').checked = true;
                    updateAcompVisibility(aTipo);

                    if (document.getElementById('dois_resps').checked) {
                        document.getElementById('dois_resps_visual').checked = true;
                        toggleResps(2);
                    }

                    // Sincroniza data mínima de volta se já houver data de ida salva
                    var elIda = document.getElementById('data_ida');
                    var elVolta = document.getElementById('data_volta');
                    if (elIda && elVolta && elIda.value) {
                        elVolta.min = elIda.value;
                    }
                }, 300);
            } catch (e) { }
        }

        function attachAutosave() {
            for (var i = 0; i < ids.length; i++) {
                var el = document.getElementById(ids[i]);
                if (!el) continue;
                el.addEventListener('input', saveForm);
                el.addEventListener('change', saveForm);
            }
        }

        // ========== PAYLOAD E VALIDAÇÃO ==========
        function getPayload() {
            return {
                slug: 'autorizacao-viagem-menor',
                tipo: 'autorizacao_viagem',
                entidade: 'Viagem',
                menor_nome: document.getElementById('menor_nome').value.trim(),
                menor_nascimento: formatDateBR(document.getElementById('menor_nascimento').value),
                menor_doc: document.getElementById('menor_doc').value.trim(),
                viagem_tipo: document.getElementById('viagem_tipo').value,
                destino: document.getElementById('destino').value.trim(),
                data_ida: formatDateBR(document.getElementById('data_ida').value),
                data_volta: formatDateBR(document.getElementById('data_volta').value),
                acompanhante_tipo: document.getElementById('acompanhante_tipo').value,
                acompanhante_nome: document.getElementById('acomp_nome').value.trim(),
                acompanhante_cpf: document.getElementById('acomp_cpf').value.trim(),
                acompanhante_doc: '',
                acompanhante_parentesco: document.getElementById('acomp_parentesco').value.trim(),
                resp1_nome: document.getElementById('resp1_nome').value.trim(),
                resp1_cpf: document.getElementById('resp1_cpf').value.trim(),
                resp1_doc: '',
                resp1_parentesco: document.getElementById('resp1_parentesco').value,
                dois_resps: document.getElementById('dois_resps').checked,
                resp2_nome: document.getElementById('resp2_nome').value.trim(),
                resp2_cpf: document.getElementById('resp2_cpf').value.trim(),
                resp2_doc: '',
                resp2_parentesco: document.getElementById('resp2_parentesco').value,
                cidade_uf_emissao: document.getElementById('cidade_uf_emissao').value.trim(),
                email: document.getElementById('email').value.trim(),
                telefone: document.getElementById('telefone').value.trim(),
                observacoes: '',
                accepted_terms: document.getElementById('aceite_termos') ? document.getElementById('aceite_termos').checked : false,
                terms_version: document.getElementById('terms_version') ? document.getElementById('terms_version').value : null,
                accepted_at: new Date().toISOString(),
                utm: (window.LMUTM ? LMUTM.get() : {})
            };
        }

        function clearErrors() {
            document.querySelectorAll('.input-error').forEach(function (el) {
                el.classList.remove('input-error');
            });
            ['err_menor_nascimento', 'err_data_ida', 'err_data_volta', 'err_acomp_cpf', 'err_resp1_cpf', 'err_resp2_cpf'].forEach(function (id) {
                var el = document.getElementById(id);
                if (el) el.style.display = 'none';
            });
        }

        function validateAll(p) {
            var ok = true;
            clearErrors();
            function show(id, showFlag) { var el = document.getElementById(id); if (el) el.style.display = showFlag ? 'block' : 'none'; }

            var menorNasc = formatDateBR(document.getElementById('menor_nascimento').value);
            if (!isValidDateBR(menorNasc)) { show('err_menor_nascimento', true); markError('menor_nascimento'); ok = false; }
            else show('err_menor_nascimento', false);

            var dataIda = formatDateBR(document.getElementById('data_ida').value);
            if (!isValidDateBR(dataIda)) { show('err_data_ida', true); markError('data_ida'); ok = false; }
            else show('err_data_ida', false);

            var dataVolta = formatDateBR(document.getElementById('data_volta').value);
            if (!isValidDateBR(dataVolta)) { show('err_data_volta', true); markError('data_volta'); ok = false; }
            else {
                var di = new Date(dateToISO(dataIda));
                var dv = new Date(dateToISO(dataVolta));
                if (isNaN(di.getTime()) || isNaN(dv.getTime()) || dv.getTime() < di.getTime()) {
                    show('err_data_volta', true); markError('data_volta'); ok = false;
                } else show('err_data_volta', false);
            }

            if (p.resp1_cpf && !isValidCPF(p.resp1_cpf)) { show('err_resp1_cpf', true); markError('resp1_cpf'); ok = false; }
            else show('err_resp1_cpf', false);

            if (p.resp2_cpf && !isValidCPF(p.resp2_cpf)) { show('err_resp2_cpf', true); markError('resp2_cpf'); ok = false; }
            else show('err_resp2_cpf', false);

            if (p.acompanhante_cpf && !isValidCPF(p.acompanhante_cpf)) { show('err_acomp_cpf', true); markError('acomp_cpf'); ok = false; }
            else show('err_acomp_cpf', false);

            if (p.acompanhante_tipo !== 'desacompanhado') {
                if (!p.acompanhante_nome || !p.acompanhante_parentesco) { ok = false; }
            }

            // Email obrigatório
            if (!p.email || !p.email.includes('@')) {
                ok = false;
                var emailInput = document.getElementById('email');
                if (emailInput) emailInput.classList.add('input-error');
            } else {
                var emailInput = document.getElementById('email');
                if (emailInput) emailInput.classList.remove('input-error');
            }

            if (!p.menor_nome) { ok = false; var el = document.getElementById('menor_nome'); if (el) el.classList.add('input-error'); }
            if (!p.resp1_nome) { ok = false; var el = document.getElementById('resp1_nome'); if (el) el.classList.add('input-error'); }
            if (!p.destino) { ok = false; var el = document.getElementById('destino'); if (el) el.classList.add('input-error'); }
            if (!p.cidade_uf_emissao) { ok = false; var el = document.getElementById('cidade_uf_emissao'); if (el) el.classList.add('input-error'); }

            return ok;
        }

        function showStepError(msg) {
            var container = document.getElementById('stepError');
            var msgEl = document.getElementById('stepErrorMsg');
            if (!container || !msgEl) return;
            msgEl.textContent = msg;
            container.style.display = 'flex';
            container.style.animation = 'none';
            void container.offsetHeight;
            container.style.animation = 'fadeSlideDown 0.35s ease forwards';
            container.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        function clearStepError() {
            var container = document.getElementById('stepError');
            if (container) container.style.display = 'none';
        }

        function markError(id) {
            var el = document.getElementById(id);
            if (el) el.classList.add('input-error');
        }

        function validateStep(step) {
            clearStepError();
            clearErrors();
            var p = getPayload();
            var msg = '';
            if (step === 1) {
                var menorNasc = formatDateBR(document.getElementById('menor_nascimento').value);
                var dataIda = formatDateBR(document.getElementById('data_ida').value);
                var dataVolta = formatDateBR(document.getElementById('data_volta').value);
                var di = new Date(dateToISO(dataIda));
                var dv = new Date(dateToISO(dataVolta));

                if (!p.menor_nome) {
                    msg = 'Digite o nome da criança ou adolescente.';
                    markError('menor_nome');
                } else if (!p.menor_nascimento || !isValidDateBR(menorNasc)) {
                    msg = 'Informe uma data de nascimento válida para a criança.';
                    markError('menor_nascimento');
                    var errNasc = document.getElementById('err_menor_nascimento');
                    if (errNasc) errNasc.style.display = 'block';
                } else if (!p.destino) {
                    msg = 'Informe a cidade de destino da viagem.';
                    markError('destino');
                } else if (!p.data_ida || !isValidDateBR(dataIda)) {
                    msg = 'Selecione uma data de ida válida.';
                    markError('data_ida');
                    var errIda = document.getElementById('err_data_ida');
                    if (errIda) errIda.style.display = 'block';
                } else if (!p.data_volta || !isValidDateBR(dataVolta)) {
                    msg = 'Selecione uma data de volta válida.';
                    markError('data_volta');
                    var errVolta = document.getElementById('err_data_volta');
                    if (errVolta) {
                        errVolta.textContent = 'Selecione uma data de volta válida.';
                        errVolta.style.display = 'block';
                    }
                } else if (isNaN(di.getTime()) || isNaN(dv.getTime()) || dv.getTime() < di.getTime()) {
                    msg = 'A data de volta não pode ser anterior à data de ida. Confira o ano selecionado (ex.: 2026 ou 2027).';
                    markError('data_volta');
                    var errVolta2 = document.getElementById('err_data_volta');
                    if (errVolta2) {
                        errVolta2.textContent = 'A data de volta não pode ser antes da data de ida (verifique o ano).';
                        errVolta2.style.display = 'block';
                    }
                }
            } else if (step === 2) {
                if (!p.acompanhante_tipo) {
                    msg = 'Selecione com quem a criança vai viajar.';
                    markError('acompanhante_tipo');
                } else if (p.acompanhante_tipo !== 'desacompanhado') {
                    if (!p.acompanhante_nome) {
                        msg = 'Informe o nome completo do acompanhante.';
                        markError('acomp_nome');
                    } else if (!p.acompanhante_parentesco) {
                        msg = 'Informe o parentesco ou vínculo do acompanhante.';
                        markError('acomp_parentesco');
                    } else if (p.acompanhante_cpf && !isValidCPF(p.acompanhante_cpf)) {
                        msg = 'CPF do acompanhante inválido. Corrija o número ou deixe em branco para preencher depois.';
                        markError('acomp_cpf');
                        var errAcomp = document.getElementById('err_acomp_cpf');
                        if (errAcomp) errAcomp.style.display = 'block';
                    }
                }
            } else if (step === 3) {
                if (!p.resp1_nome) {
                    msg = 'Informe o nome completo do responsável.';
                    markError('resp1_nome');
                } else if (p.resp1_cpf && !isValidCPF(p.resp1_cpf)) {
                    msg = 'CPF do responsável 1 inválido. Corrija o número ou deixe em branco para preencher depois.';
                    markError('resp1_cpf');
                    var errR1 = document.getElementById('err_resp1_cpf');
                    if (errR1) errR1.style.display = 'block';
                } else if (p.dois_resps && !p.resp2_nome) {
                    msg = 'Informe o nome completo do segundo responsável.';
                    markError('resp2_nome');
                } else if (p.dois_resps && p.resp2_cpf && !isValidCPF(p.resp2_cpf)) {
                    msg = 'CPF do responsável 2 inválido. Corrija o número ou deixe em branco para preencher depois.';
                    markError('resp2_cpf');
                    var errR2 = document.getElementById('err_resp2_cpf');
                    if (errR2) errR2.style.display = 'block';
                } else if (!p.cidade_uf_emissao) {
                    msg = 'Informe a sua cidade para assinatura do documento.';
                    markError('cidade_uf_emissao');
                } else if (!p.email || !p.email.includes('@')) {
                    msg = 'Informe um e-mail válido para receber a cópia do documento.';
                    markError('email');
                }
            }
            if (msg) { showStepError(msg); return false; }
            return true;
        }

        // ========== NAVEGAÇÃO ENTRE STEPS ==========
        var currentStep = 1;
        function showStep(step, autoScroll = true) {
            currentStep = step;
            document.querySelectorAll('.form-step').forEach(s => {
                var n = parseInt(s.getAttribute('data-step'));
                s.classList.toggle('step-active', n === step);
            });
            document.querySelectorAll('.step-item').forEach(it => {
                var n = parseInt(it.getAttribute('data-step'));
                it.classList.toggle('active', n === step);
                it.classList.toggle('completed', n < step);
            });
            if (autoScroll) {
                setTimeout(() => {
                    var si = document.querySelector('.step-indicator');
                    if (si) si.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }, 50);
            }
        }

        document.getElementById('nextStep1').onclick = function () { clearStepError(); if (validateStep(1)) showStep(2); };
        document.getElementById('nextStep2').onclick = function () { clearStepError(); if (validateStep(2)) showStep(3); };
        document.getElementById('prevStep2').onclick = function () { clearStepError(); showStep(1); if (previewWrap.style.display !== 'none') editarDados(); };
        document.getElementById('prevStep3').onclick = function () { clearStepError(); showStep(2); if (previewWrap.style.display !== 'none') editarDados(); };

        // ========== INICIALIZAÇÃO ==========
        document.addEventListener('DOMContentLoaded', function () {
            const principaisCidades = ["São Paulo/SP", "Rio de Janeiro/RJ", "Brasília/DF", "Salvador/BA", "Belo Horizonte/MG", "Curitiba/PR", "Manaus/AM", "Recife/PE", "Porto Alegre/RS", "Florianópolis/SC", "Blumenau/SC", "Balneário Camboriú/SC", "Indaial/SC", "Itajaí/SC", "Joinville/SC", "Campinas/SP", "Guarulhos/SP", "Goiânia/GO", "Belém/PA"];
            const datalist = document.getElementById('lista_cidades');
            if (datalist) {
                principaisCidades.forEach(c => {
                    const opt = document.createElement('option');
                    opt.value = c;
                    datalist.appendChild(opt);
                });
            }

            ['resp1_cpf', 'resp2_cpf', 'acomp_cpf'].forEach(id => {
                var el = document.getElementById(id);
                if (el) el.addEventListener('input', function () { this.value = maskCPF(this.value); });
            });

            var inputDataIda = document.getElementById('data_ida');
            var inputDataVolta = document.getElementById('data_volta');
            var errDataVolta = document.getElementById('err_data_volta');

            function checkDatesRealtime() {
                if (!inputDataIda || !inputDataVolta) return;
                if (inputDataIda.value) {
                    inputDataVolta.min = inputDataIda.value;
                }
                if (inputDataIda.value && inputDataVolta.value) {
                    if (inputDataVolta.value < inputDataIda.value) {
                        inputDataVolta.classList.add('input-error');
                        if (errDataVolta) {
                            errDataVolta.textContent = 'A data de volta não pode ser antes da data de ida (verifique o ano).';
                            errDataVolta.style.display = 'block';
                        }
                    } else {
                        inputDataVolta.classList.remove('input-error');
                        if (errDataVolta) errDataVolta.style.display = 'none';
                        clearStepError();
                    }
                }
            }

            if (inputDataIda) inputDataIda.addEventListener('change', checkDatesRealtime);
            if (inputDataVolta) {
                inputDataVolta.addEventListener('change', checkDatesRealtime);
                inputDataVolta.addEventListener('input', checkDatesRealtime);
            }

            var chkSemVolta = document.getElementById('sem_volta_definida');
            if (chkSemVolta && inputDataVolta) {
                chkSemVolta.addEventListener('change', function () {
                    if (this.checked) {
                        var baseDate = (inputDataIda && inputDataIda.value) ? new Date(inputDataIda.value + 'T12:00:00') : new Date();
                        if (isNaN(baseDate.getTime())) baseDate = new Date();
                        baseDate.setFullYear(baseDate.getFullYear() + 2);
                        var mm = String(baseDate.getMonth() + 1).padStart(2, '0');
                        var dd = String(baseDate.getDate()).padStart(2, '0');
                        inputDataVolta.value = baseDate.getFullYear() + '-' + mm + '-' + dd;
                        inputDataVolta.disabled = true;
                        checkDatesRealtime();
                        saveForm();
                    } else {
                        inputDataVolta.disabled = false;
                    }
                });
            }

            // P4 — Keyboard friendly: foco no primeiro input + Enter para avançar
            var firstInput = document.getElementById('menor_nome');
            if (firstInput) {
                setTimeout(function () { firstInput.focus({ preventScroll: true }); }, 300);
            }

            document.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' && !e.shiftKey) {
                    var target = e.target;
                    var isInput = target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA';
                    var isBtn = target.tagName === 'BUTTON';
                    if (isInput && !isBtn && target.type !== 'textarea') {
                        e.preventDefault();
                        var step = currentStep;
                        var nextBtn = document.getElementById('nextStep' + step);
                        if (nextBtn && !nextBtn.disabled) nextBtn.click();
                    }
                }
            });
        });

        loadForm();
        attachAutosave();
        showStep(1, false);
        updateViagem('nacional');
        updateAcompVisibility('outro_responsavel');

        // ========== PREVIEW E PAGAMENTO ==========
        var btnPreview = document.getElementById('btnPreview');
        var btnPagar = document.getElementById('btnPagar');
        var previewWrap = document.getElementById('previewWrap');
        var previewBox = document.getElementById('previewBox');
        var paySection = document.getElementById('paySection');

        function editarDados() {
            previewWrap.style.display = 'none';
            paySection.style.display = 'none';
            btnPreview.style.display = 'block';
            btnPagar.disabled = true;
            var wa = document.querySelector('.whatsapp-float');
            if (wa) wa.classList.remove('wa-hidden');
            var sb = document.querySelector('.sticky-bottom-bar');
            if (sb) sb.classList.remove('sb-hidden');
            var formArea = document.getElementById('formArea');
            if (formArea) formArea.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }

        function captureLead(p) {
            fetch('/api/capture-lead', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    email: p.email,
                    telefone: p.telefone,
                    nome: p.resp1_nome || p.menor_nome,
                    slug: 'autorizacao-viagem-menor',
                    payload: p
                })
            }).catch(err => console.log('Lead capture bg error', err));
        }

        // --- GERAÇÃO DO TEXTO DA PRÉVIA (CLIENT-SIDE, MESMO TEMPLATE DO generate-doc.js) ---
        function formatarDocumentoCliente(cpf, doc) {
            var partes = [];
            if (cpf && cpf.trim() !== '') partes.push('CPF nº ' + cpf);
            if (doc && doc.trim() !== '') partes.push('documento de identificação nº ' + doc);
            if (partes.length === 0) return 'portador(a) do CPF nº ____________________';
            if (partes.length === 1) return 'portador(a) do ' + partes[0];
            return 'portador(a) do ' + partes[0] + ' e do ' + partes[1];
        }

        function gerarViagemPreviewClientSide(p) {
            var paragrafos = [];

            var docResp1 = formatarDocumentoCliente(p.resp1_cpf, p.resp1_doc);
            var textoQualificacao = 'Eu, ' + (p.resp1_nome || '____________________') + ', ' + docResp1;

            if (p.dois_resps && p.resp2_nome) {
                var docResp2 = formatarDocumentoCliente(p.resp2_cpf, p.resp2_doc);
                textoQualificacao += ', e eu, ' + (p.resp2_nome || '____________________') + ', ' + docResp2;
            }

            var docMenor = p.menor_doc ? ('portador(a) do documento de identificação nº ' + p.menor_doc) : 'portador(a) do documento de identificação nº ____________________';
            var tipoViagem = (p.viagem_tipo && p.viagem_tipo.toLowerCase() === 'internacional') ? 'internacional' : 'nacional';

            textoQualificacao += ', na qualidade de pais/responsáveis legais do(a) menor ' + (p.menor_nome || '____________________') + ', nascido(a) em ' + (p.menor_nascimento || '___/___/____') + ', ' + docMenor + ', AUTORIZO(AMOS) EXPRESSAMENTE a referida criança/adolescente a realizar viagem ' + tipoViagem + ', conforme as especificações descritas nesta autorização.';
            paragrafos.push(textoQualificacao);

            var destino = p.destino || '____________________';
            var dataIda = p.data_ida || '___/___/____';
            var dataVolta = p.data_volta || '___/___/____';
            paragrafos.push('A presente autorização é válida exclusivamente para a viagem com destino a ' + destino + ', com partida em ' + dataIda + ' e retorno previsto para ' + dataVolta + '. Qualquer alteração nas datas ou destino requer uma nova autorização formal.');

            if (p.acompanhante_tipo === 'desacompanhado') {
                paragrafos.push('O(A) menor viajará desacompanhado(a), sob os cuidados e responsabilidade da companhia de transporte, conforme as normas vigentes.');
            } else {
                var docAcomp = formatarDocumentoCliente(p.acompanhante_cpf, p.acompanhante_doc);
                var nomeAcomp = p.acompanhante_nome || '____________________';
                var parentescoAcomp = p.acompanhante_parentesco || '____________________';
                paragrafos.push('O(A) menor viajará acompanhado(a) por ' + nomeAcomp + ', ' + docAcomp + ', que possui parentesco/vínculo de ' + parentescoAcomp + ' com o(a) menor, sendo este(a) responsável por sua segurança, saúde e bem-estar durante toda a viagem.');
            }

            paragrafos.push('Ressalto que esta autorização é concedida em caráter específico para o trajeto e período supramencionados, não conferindo poderes gerais ou irrestritos, devendo ser apresentada às autoridades competentes sempre que solicitada.');

            return { corpo_paragrafos: paragrafos };
        }

        // --- BOTÃO PRÉVIA (VERSÃO "PAYWALL" - BLOQUEIA O RESTO) ---
        if (btnPreview) {
            btnPreview.addEventListener('click', function () {

                if (!validateStep(1)) { showStep(1); return; }
                if (!validateStep(2)) { showStep(2); return; }
                if (!validateStep(3)) { return; }

                var payload = getPayload();
                if (!validateAll(payload)) {
                    showStepError('Verifique os campos destacados em vermelho.');
                    return;
                }

                saveForm();
                if (payload.email || payload.telefone) captureLead(payload);

                var out = gerarViagemPreviewClientSide(payload);

                // --- PRÉVIA COMPLETA DO DOCUMENTO ---
                var paragraphs = out.corpo_paragrafos || [];
                var textContent = paragraphs.join('\n\n');

                var pBox = document.getElementById('previewBox');
                pBox.innerHTML = '';

                var header = document.createElement('div');
                header.style.cssText = 'text-align:center; border-bottom:2px solid #000; padding-bottom:15px; margin-bottom:25px;';
                header.innerHTML = '<div style="font-size:32px; margin-bottom:5px;">⚖️</div>' +
                    '<h2 style="font-family:\'Times New Roman\',serif; text-transform:uppercase; margin:0; font-size:18px; color:#000;">Autorização de Viagem</h2>' +
                    '<p style="font-family:Arial,sans-serif; font-size:11px; margin:5px 0 0 0; color:#555;">Conforme Resolução CNJ nº 295/2019 e Estatuto da Criança e do Adolescente</p>';
                pBox.appendChild(header);

                var body = document.createElement('div');
                body.className = 'preview-body';
                body.style.cssText = 'font-family:\'Times New Roman\',serif; font-size:15px; line-height:1.6; text-align:justify; color:#000;';
                textContent.split('\n\n').forEach(function (para) {
                    var p = document.createElement('p');
                    p.textContent = para;
                    body.appendChild(p);
                });
                pBox.appendChild(body);

                var sampleNote = document.createElement('div');
                sampleNote.style.cssText = 'margin-top:25px; background:#ecfdf5; border:1px solid #a7f3d0; border-radius:8px; padding:12px 16px; text-align:center;';
                sampleNote.innerHTML = '<div style="font-family:Arial,sans-serif; font-size:12px; color:#065f46; line-height:1.5;">' +
                    '<strong>Prévia completa do seu documento.</strong><br>' +
                    'Após o pagamento, você baixa em PDF e Word, pronto para imprimir e reconhecer firma em cartório.</div>';
                pBox.appendChild(sampleNote);

                var footer = document.createElement('div');
                footer.style.cssText = 'margin-top:20px; text-align:center; font-family:Arial,sans-serif; font-size:10px; color:#999;';
                footer.textContent = 'Pré-visualização gerada por CartasApp.com.br';
                pBox.appendChild(footer);

                pBox.style.whiteSpace = 'normal';
                pBox.style.userSelect = 'none';
                pBox.style.webkitUserSelect = 'none';
                pBox.style.msUserSelect = 'none';

                // -------------------------------------

                previewWrap.style.display = 'block';
                paySection.style.display = 'block';
                btnPreview.style.display = 'none';
                var wa = document.querySelector('.whatsapp-float');
                if (wa) wa.classList.add('wa-hidden');
                var sb = document.querySelector('.sticky-bottom-bar');
                if (sb) sb.classList.add('sb-hidden');

                setTimeout(function () {
                    if (previewWrap) previewWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }, 300);

                if (typeof gtag === 'function') {
                    var tipoViagemLabel = (document.getElementById('viagem_tipo') || {}).value || 'nacional';
                    gtag('event', 'generate_lead', { 'event_category': 'engagement', 'event_label': 'viagem_' + tipoViagemLabel, 'value': 2.00, 'currency': 'BRL' });
                }

                localStorage.setItem('pendingPayload', JSON.stringify(payload));
                btnPagar.disabled = false;
            });
        }

        if (btnPagar) btnPagar.addEventListener('click', function () {
            document.getElementById('modalTermos').style.display = 'flex';
        });

        document.getElementById('btnCancelarTermos').onclick = function () {
            document.getElementById('modalTermos').style.display = 'none';
        };

        document.getElementById('btnConfirmarTermos').onclick = async function () {
            var btnConfirm = document.getElementById('btnConfirmarTermos');
            var checkbox = document.getElementById('aceite_termos');
            var errTermos = document.getElementById('err_aceite_termos');
            if (!checkbox.checked) {
                if (errTermos) { errTermos.textContent = 'Marque a caixa acima para continuar.'; errTermos.style.display = 'block'; }
                return;
            }
            if (errTermos) errTermos.style.display = 'none';
            btnConfirm.disabled = true;
            btnConfirm.classList.add('loading');
            btnConfirm.textContent = 'Processando...';

            try {
                var payload = getPayload();
                saveForm();
                localStorage.setItem('pendingPayload', JSON.stringify(payload));
                var slugStr = 'autorizacao-viagem-menor';
                // Cupom da URL (cross-sell do success.html)
                var coupon = new URL(location.href).searchParams.get('coupon');
                var body = { slug: slugStr, payload: payload, utm: (window.LMUTM ? LMUTM.get() : {}) };
                if (coupon) body.coupon = coupon;
                var r = await fetch('/api/mp-checkout', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body)
                });
                var data = await r.json();
                if (!r.ok) throw new Error(data.error || 'Erro no pagamento');
                document.getElementById('modalTermos').style.display = 'none';
                localStorage.setItem('lastOrderId', data.order_id || '');
                if (typeof gtag === 'function') {
                    gtag('event', 'begin_checkout', {
                        value: 39.9,
                        currency: 'BRL',
                        items: [{ item_id: slugStr }]
                    });
                }
                location.href = data.init_point;
            } catch (e) {
                if (errTermos) {
                    errTermos.textContent = 'Não foi possível iniciar o pagamento. Tente novamente em instantes. (' + e.message + ')';
                    errTermos.style.display = 'block';
                }
                btnConfirm.disabled = false;
                btnConfirm.classList.remove('loading');
                btnConfirm.textContent = 'Confirmar e Pagar';
            }
        };

        // Re-engaja usuários que já compraram e voltam à página
        if (window.LMRecovery && typeof LMRecovery.offerRecover === 'function') {
            LMRecovery.offerRecover();
        }

        // ========== AVALIAÇÕES REAIS (busca no Supabase) ==========
        async function carregarAvaliacoes() {
            try {
                const resp = await fetch('/api/reviews');
                const data = await resp.json();
                const container = document.getElementById('reviewsContainer');
                if (!container || !data.reviews || data.reviews.length === 0) {
                    if (container) container.innerHTML = '<div style="grid-column: 1 / -1; text-align:center; color: var(--text-secondary); padding: 32px;">Ainda não há avaliações publicadas. Seja o primeiro a avaliar após sua compra!</div>';
                    return;
                }
                container.innerHTML = data.reviews.map(r => {
                    const inicial = (r.nome || 'Cliente').charAt(0).toUpperCase();
                    const estrelas = '★'.repeat(r.estrelas) + '☆'.repeat(5 - r.estrelas);
                    const nomeCurto = (r.nome || 'Cliente').split(' ')[0];
                    const comentario = r.comentario || '';
                    return `
                        <div class="testimonial-card">
                            <div class="testimonial-header">
                                <div class="testimonial-avatar" style="background:linear-gradient(135deg,#475569,#334155);">${inicial}</div>
                                <div>
                                    <div style="font-size: 12px; font-weight: bold; color: var(--text-primary); display:flex; align-items:center; gap:2px;">
                                        ${nomeCurto} <span class="verified-badge">✓ Compra verificada</span>
                                    </div>
                                </div>
                                <div style="color: #fbbf24; margin-bottom: 6px; font-size:12px;">${estrelas}</div>
                                <p style="font-size: 13px; color: var(--text-secondary); line-height: 1.5; margin: 0;">"${comentario}"</p>
                            </div>
                        </div>
                    `;
                }).join('');
            } catch (e) {
                console.error('[reviews] Erro ao carregar:', e);
                const container = document.getElementById('reviewsContainer');
                if (container) container.innerHTML = '<div style="grid-column: 1 / -1; text-align:center; color: var(--text-secondary); padding: 32px;">Não foi possível carregar as avaliações no momento.</div>';
            }
        }
        carregarAvaliacoes();
    

