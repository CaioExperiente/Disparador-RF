/* Tela de ativação / status da licença. Injetada nas páginas existentes (não altera o resto do sistema). */
(function () {
  'use strict';
  var fetchOriginal = window.fetch.bind(window);
  var st = null, aberto = false, bloqueado = false, el = null, badge = null, ultimaMsg = '';
  var fmt = function (ms) { return new Date(ms).toLocaleString('pt-BR'); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (m) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]; }); };
  function restante(ms) {
    var m = Math.floor(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
    if (d >= 1) return d + (d === 1 ? ' dia' : ' dias') + (h ? ' e ' + h + ' h' : '');
    if (m >= 60) return Math.floor(m / 60) + ' h e ' + (m % 60) + ' min';
    return Math.max(m, 0) + ' min';
  }

  var css = '#kg-ov{position:fixed;inset:0;z-index:2147483000;display:none;align-items:center;justify-content:center;padding:18px;background:rgba(5,5,7,.94);backdrop-filter:blur(6px);font-family:"Segoe UI",system-ui,sans-serif;color:#f2f2f2}' +
    '#kg-ov.on{display:flex}#kg-box{width:100%;max-width:520px;background:linear-gradient(160deg,#1a0b0e,#0c0709);border:1px solid #5c0f17;border-radius:18px;padding:26px;box-shadow:0 0 40px #e11d2a33}' +
    '#kg-box h2{margin:0 0 4px;font-size:22px}#kg-box .sub{color:#a3a3a3;font-size:14px;margin:0 0 16px}' +
    '#kg-box textarea{width:100%;height:110px;resize:none;background:#0b0b0d;color:#f2f2f2;border:1px solid #2c1014;border-radius:10px;padding:10px 12px;font:13px/1.4 Consolas,monospace;word-break:break-all}' +
    '#kg-box textarea:focus{outline:0;border-color:#e11d2a}' +
    '#kg-box .b{margin-top:12px;display:flex;gap:10px;flex-wrap:wrap}#kg-box button{padding:12px 22px;border:0;border-radius:12px;color:#fff;font:inherit;font-weight:700;cursor:pointer;background:linear-gradient(#ff3b3b,#a30f1b)}' +
    '#kg-box button.s{background:#150b0d;border:1px solid #7d0b14;font-weight:600}#kg-box button:disabled{opacity:.6;cursor:wait}' +
    '#kg-msg{margin-top:12px;padding:11px 13px;border-radius:10px;font-size:14px;display:none;line-height:1.45}#kg-msg.err{display:block;background:#2a0b10;border:1px solid #7d0b14;color:#ffb4b4}#kg-msg.ok{display:block;background:#0b2314;border:1px solid #14693a;color:#a7f3c3}' +
    '#kg-box .meta{margin-top:14px;font-size:12px;color:#a3a3a3;line-height:1.6;word-break:break-all}#kg-box .meta b{color:#d4d4d4}' +
    '#kg-badge{position:fixed;right:14px;bottom:14px;z-index:2147482000;padding:8px 13px;border-radius:999px;border:1px solid #5c0f17;background:#0d0709;color:#ddd;font:12px "Segoe UI",system-ui,sans-serif;cursor:pointer;opacity:.85}#kg-badge:hover{opacity:1}#kg-badge.w{border-color:#f59e0b;color:#fbbf24}';

  function montar() {
    if (el) return;
    var s = document.createElement('style'); s.textContent = css; document.head.appendChild(s);
    el = document.createElement('div'); el.id = 'kg-ov'; document.body.appendChild(el);
    badge = document.createElement('div'); badge.id = 'kg-badge'; badge.style.display = 'none';
    badge.onclick = function () { aberto = true; desenhar(); }; document.body.appendChild(badge);
  }

  function desenhar(sucesso) {
    montar();
    var s = st || {}, ativa = s.ok, podeFechar = ativa && !bloqueado;
    var titulo = ativa ? 'Licença do sistema' : 'Ativação do sistema';
    var aviso = ativa ? '' : (s.motivo || 'Insira a chave de ativação para liberar o sistema.');
    var html = '<div id="kg-box"><h2>' + esc(s.software || 'Disparo WhatsApp') + '</h2><p class="sub">' + titulo + '</p>';
    if (ativa) {
      html += '<div id="kg-msg" class="ok" style="display:block">' + (sucesso ? '<b>Sistema ativado com sucesso!</b><br>' : 'Licença ativa. ') +
        'Válida até <b>' + fmt(s.expiraEm) + '</b> (restam ' + restante(s.restanteMs) + ').</div>';
    } else {
      html += '<div id="kg-msg" class="err" style="display:block">' + esc(aviso) + '</div>';
    }
    if (s.podeAtivar === false) {
      html += '<p class="sub" style="margin-top:14px">Para inserir uma chave, abra o sistema no computador onde ele está instalado.</p>';
    } else if (s.codigo !== 'sem_chave_publica') {
      html += '<p class="sub" style="margin:16px 0 6px">' + (ativa ? 'Renovar com uma nova chave:' : 'Cole a chave recebida do administrador:') + '</p>' +
        '<textarea id="kg-in" spellcheck="false" placeholder="KG-XXXXXX-XXXXXX-…"></textarea>' +
        '<div class="b"><button id="kg-go">' + (ativa ? 'Aplicar nova chave' : 'Ativar sistema') + '</button>' + (podeFechar ? '<button class="s" id="kg-x">Fechar</button>' : '') + '</div><div id="kg-r"></div>';
    } else if (podeFechar) html += '<div class="b"><button class="s" id="kg-x">Fechar</button></div>';
    html += '<div class="meta">' + (s.expiraEm ? 'Início: <b>' + fmt(s.inicioEm) + '</b> · Fim: <b>' + fmt(s.expiraEm) + '</b><br>' : '') +
      (s.recibo ? 'Código de confirmação (informe ao administrador, se solicitado): <b>' + esc(s.recibo) + '</b><br>' : '') +
      (s.maquinaId ? 'ID deste computador: <b>' + esc(s.maquinaId) + '</b>' : '') + '</div></div>';
    el.innerHTML = html; el.className = (aberto || !ativa) ? 'on' : '';
    var go = document.getElementById('kg-go'), x = document.getElementById('kg-x');
    if (x) x.onclick = function () { aberto = false; el.className = ''; };
    if (go) go.onclick = ativar;
  }

  function ativar() {
    var campo = document.getElementById('kg-in'), go = document.getElementById('kg-go'), r = document.getElementById('kg-r');
    var chave = (campo.value || '').trim();
    if (!chave) { r.innerHTML = '<div id="kg-msg" class="err">Cole a chave de ativação no campo acima.</div>'; return; }
    go.disabled = true;
    fetchOriginal('/api/licenca/ativar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chave: chave }) })
      .then(function (resp) { return resp.json().catch(function () { return { ok: false, motivo: 'Resposta inválida do servidor.' }; }); })
      .then(function (d) {
        go.disabled = false;
        if (d && d.ok) {
          ultimaMsg = d.mensagem || ''; aberto = true;
          atualizar().then(function () {
            desenhar(d.tipo === 'licenca');
            if (d.tipo === 'revogacao' || !d.licencaOk) { var rr = document.getElementById('kg-r'); if (rr) rr.innerHTML = '<div id="kg-msg" class="ok">' + esc(ultimaMsg) + '</div>'; }
            if (d.licencaOk) setTimeout(function () { location.reload(); }, 2800);
          });
        } else {
          r.innerHTML = '<div id="kg-msg" class="err">' + esc((d && d.motivo) || 'Não foi possível ativar.') + '</div>';
        }
      }).catch(function () { go.disabled = false; r.innerHTML = '<div id="kg-msg" class="err">Não foi possível falar com o sistema. Verifique se ele está em execução.</div>'; });
  }

  function atualizar() {
    return fetchOriginal('/api/licenca/status').then(function (r) { return r.json(); }).then(function (d) {
      st = d; bloqueado = !d.ok;
      montar();
      if (!d.ok) { desenhar(); badge.style.display = 'none'; }
      else {
        if (!aberto) el.className = '';
        badge.style.display = 'block'; badge.className = d.restanteMs < 3 * 86400000 ? 'w' : '';
        badge.textContent = 'Licença · restam ' + restante(d.restanteMs);
        if (aberto) desenhar();
      }
    }).catch(function () {});
  }

  // Qualquer resposta "403 licença" vinda da API abre a tela de ativação na hora
  window.fetch = function () {
    var args = arguments;
    return fetchOriginal.apply(window, args).then(function (resp) {
      try {
        var url = String(args[0] && args[0].url || args[0] || '');
        if (resp.status === 403 && url.indexOf('/api/') >= 0 && url.indexOf('/api/licenca/') < 0) {
          resp.clone().json().then(function (d) { if (d && d.licenca) { st = d.licenca; bloqueado = true; desenhar(); } }).catch(function () {});
        }
      } catch (e) {}
      return resp;
    });
  };

  function iniciar() { atualizar(); setInterval(atualizar, 30000); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar); else iniciar();
})();
