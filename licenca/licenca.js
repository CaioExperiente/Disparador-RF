'use strict';
// =====================================================================
// LICENÇA (KEYGEN) — lado do CLIENTE.
// Este módulo só conhece a chave PÚBLICA (licenca/chave_publica.js).
// Valida chaves assinadas pelo administrador (Ed25519), guarda a ativação no
// computador (3 locais, com selo de integridade) e bloqueia o acesso quando
// a licença vence. Nunca apaga dados, planilhas, histórico ou sessões.
// =====================================================================
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const nucleo = require('./nucleo');

const SOFTWARE = 'Disparo WhatsApp — Rodízio Multichips';
const SAL = 'kg|disparo-whatsapp|estado|v1';
const TOLERANCIA_RELOGIO = 10 * 60 * 1000;     // recuo de relógio tolerado
const GRAVAR_VISTO_A_CADA = 30 * 1000;

// ---- identificação do computador ----
function lerMachineGuid() {
  try {
    if (process.platform === 'win32') {
      const o = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const m = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(o); if (m) return m[1];
    } else if (fs.existsSync('/etc/machine-id')) return fs.readFileSync('/etc/machine-id', 'utf8').trim();
  } catch (e) {}
  return os.hostname() + '|' + os.arch() + '|' + ((os.cpus()[0] || {}).model || '');
}
function idMaquina() {
  const bruto = crypto.createHash('sha256').update('KG-MAQ|' + lerMachineGuid()).digest('hex');
  const bytes = Buffer.from(bruto.slice(0, 12), 'hex');
  return { bruto, bytes, exibicao: nucleo.formatarMaquinaId(bytes) };
}

const canon = o => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)) ? Object.keys(v).sort().reduce((a, c) => (a[c] = v[c], a), {}) : v);
const fmt = ms => new Date(ms).toLocaleString('pt-BR');
const novoEstado = () => ({ v: 1, licenca: null, revogadas: [], usadas: {}, vistoEm: 0 });

function carregarChavePublica(dir) {
  try { const k = require(path.join(dir, 'chave_publica.js')); return typeof k === 'string' && k.includes('BEGIN PUBLIC KEY') ? k : null; } catch (e) { return null; }
}

function criarGestor(opc = {}) {
  const agora = opc.agora || Date.now;
  const dirLic = opc.dirLicenca || __dirname;
  const dirUsuario = opc.dirUsuario || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'DisparoWhatsApp');
  const extra = opc.armazenamentoExtra || null;
  const chavePublica = opc.chavePublica !== undefined ? opc.chavePublica : carregarChavePublica(dirLic);
  const maquina = opc.idMaquina || idMaquina();
  const chaveMac = crypto.createHash('sha256').update(SAL + '|' + maquina.bruto).digest();

  const arq = p => ({
    ler: () => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } },
    gravar: s => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); }
  });
  const locais = [arq(path.join(dirLic, 'licenca.dat')), arq(path.join(dirUsuario, 'licenca.dat'))];
  if (extra) locais.push(extra);

  const selar = e => { const d = JSON.parse(canon(e)); return JSON.stringify({ d, m: crypto.createHmac('sha256', chaveMac).update(canon(d)).digest('hex') }); };
  function abrir(txt) {
    try {
      const o = JSON.parse(txt);
      const esperado = crypto.createHmac('sha256', chaveMac).update(canon(o.d)).digest();
      const dado = Buffer.from(String(o.m), 'hex');
      if (dado.length !== esperado.length || !crypto.timingSafeEqual(dado, esperado)) return null;
      return o.d;
    } catch (e) { return null; }
  }

  let cache = null, cacheEm = 0;
  function salvar(e) {
    const s = selar(e);
    for (const l of locais) { try { l.gravar(s); } catch (err) { console.error('[licença] falha ao gravar registro:', err.message); } }
    cache = { estado: e, adulterado: false }; cacheEm = agora();
  }
  function carregar() {
    const validos = []; let existentes = 0;
    for (const l of locais) {
      let txt = null; try { txt = l.ler(); } catch (e) {}
      if (txt == null || txt === '') continue;
      existentes++; const e = abrir(txt); if (e) validos.push(e);
    }
    if (!validos.length) return { estado: novoEstado(), adulterado: existentes > 0 };
    const m = novoEstado();
    for (const e of validos) {                       // combina as cópias: vale sempre o dado mais restritivo
      m.vistoEm = Math.max(m.vistoEm, e.vistoEm || 0);
      for (const r of e.revogadas || []) if (!m.revogadas.includes(r)) m.revogadas.push(r);
      for (const [id, u] of Object.entries(e.usadas || {})) if (!m.usadas[id] || u.ativadaEm < m.usadas[id].ativadaEm) m.usadas[id] = u;
      if (e.licenca && (!m.licenca || e.licenca.ativadaEm > m.licenca.ativadaEm)) m.licenca = e.licenca;
    }
    if (existentes < locais.length || validos.length < locais.length) { try { salvar(m); } catch (e) {} }   // repara cópias apagadas
    return { estado: m, adulterado: false };
  }
  function atual(forcar) {
    const t = agora();
    if (!forcar && cache && t >= cacheEm && t - cacheEm < 5000) return cache;
    cache = carregar(); cacheEm = t; return cache;
  }

  // Dados da licença derivados da CHAVE ASSINADA (nunca do que está gravado como prazo)
  function derivar(l) {
    if (!l || !l.token) return null;
    const r = nucleo.verificarChave(l.token, chavePublica);
    if (!r.ok || r.tipo !== 'licenca') return null;
    const d = r.dados, inicio = d.inicioEm || l.ativadaEm;
    return { id: d.id, ativadaEm: l.ativadaEm, inicioEm: d.inicioEm, expiraEm: nucleo.calcularExpiracao(d.modo, d.valor, inicio), modo: d.modo, valor: d.valor, emitidaEm: d.emitidaEm, substitui: d.substitui };
  }

  function base(extraInfo) {
    return Object.assign({ software: SOFTWARE, maquinaId: maquina.exibicao }, extraInfo || {});
  }
  const nega = (codigo, motivo, info) => base(Object.assign({ ok: false, codigo, motivo }, info));

  function avaliar() {
    if (!chavePublica) return nega('sem_chave_publica', 'Este aplicativo ainda não recebeu a chave pública do administrador. Entre em contato com o fornecedor do software.');
    const c = atual(), e = c.estado, t = agora();
    if (c.adulterado) return nega('adulterada', 'O registro da licença neste computador está inválido ou foi alterado. Insira uma chave de ativação válida.');
    if (e.vistoEm && t < e.vistoEm - TOLERANCIA_RELOGIO) return nega('relogio', 'A data e a hora do computador estão anteriores ao último uso registrado (' + fmt(e.vistoEm) + '). Corrija o relógio do Windows para continuar.');
    if (!e.licenca) return nega('nao_ativada', 'Sistema não ativado. Insira a chave de ativação fornecida pelo administrador.');
    const L = derivar(e.licenca);
    if (!L) return nega('adulterada', 'A licença registrada neste computador é inválida. Insira uma chave de ativação válida.');
    const info = { inicioEm: L.inicioEm || L.ativadaEm, expiraEm: L.expiraEm, recibo: nucleo.gerarRecibo(L.id, L.ativadaEm), idLicenca: L.id.slice(0, 8).toUpperCase() };
    if (e.revogadas.includes(L.id)) return nega('revogada', 'Esta licença foi cancelada pelo administrador. Insira uma nova chave.', info);
    if (L.inicioEm && t < L.inicioEm) return nega('aguardando', 'A licença ainda não está vigente. Ela começa em ' + fmt(L.inicioEm) + '.', info);
    if (t >= L.expiraEm) return nega('expirada', 'Licença expirada em ' + fmt(L.expiraEm) + '. Insira uma nova chave para liberar o acesso. Seus dados foram mantidos.', info);
    return base(Object.assign({ ok: true, codigo: 'ativa', motivo: '', restanteMs: L.expiraEm - t }, info));
  }

  // Marca de "último horário visto": impede voltar o relógio para estender a licença
  function tocar() {
    if (!chavePublica) return;
    const c = atual(); if (c.adulterado) return;
    const e = c.estado, t = agora();
    if (e.vistoEm && t < e.vistoEm - TOLERANCIA_RELOGIO) return;
    if (t - (e.vistoEm || 0) >= GRAVAR_VISTO_A_CADA) { e.vistoEm = t; try { salvar(e); } catch (err) {} }
  }

  const falha = (codigo, motivo) => ({ ok: false, codigo, motivo });
  function ativar(texto) {
    if (!chavePublica) return falha('sem_chave_publica', 'Este aplicativo ainda não recebeu a chave pública do administrador.');
    const r = nucleo.verificarChave(texto, chavePublica);
    if (!r.ok) return r.codigo === 'formato'
      ? falha('formato', 'Chave em formato inválido. Copie e cole a chave completa, exatamente como foi enviada.')
      : falha('assinatura', 'Chave inválida ou adulterada. Confira se copiou a chave inteira ou solicite outra ao administrador.');
    const c = atual(true), e = c.adulterado ? novoEstado() : c.estado, t = agora();
    if (e.vistoEm && t < e.vistoEm - TOLERANCIA_RELOGIO) return falha('relogio', 'A data e a hora do computador estão anteriores ao último uso registrado (' + fmt(e.vistoEm) + '). Corrija o relógio do Windows e tente novamente.');
    const d = r.dados;

    if (r.tipo === 'revogacao') {                       // código de cancelamento emitido pelo administrador
      if (!e.revogadas.includes(d.id)) e.revogadas.push(d.id);
      e.vistoEm = Math.max(e.vistoEm || 0, t); salvar(e);
      return aceita({ tipo: 'revogacao', mensagem: 'Código de cancelamento registrado. A chave correspondente foi bloqueada neste computador.' });
    }
    if (e.revogadas.includes(d.id)) return falha('revogada', 'Esta chave foi cancelada pelo administrador.');
    if (d.maquina && !d.maquina.equals(maquina.bytes)) return falha('maquina', 'Esta chave foi emitida para outro computador e não pode ser usada aqui.');
    const usada = e.usadas[d.id];
    if (usada) {
      const ehAtual = e.licenca && e.licenca.id === d.id;
      if (ehAtual && t < usada.expiraEm) return aceita({ tipo: 'licenca', jaAtiva: true, mensagem: 'Esta chave já está ativa neste computador.' });
      if (t >= usada.expiraEm) return falha('expirada', 'Esta chave já foi utilizada e está expirada. Solicite uma nova chave ao administrador.');
      return falha('utilizada', 'Esta chave já foi utilizada neste computador e foi substituída por outra. Solicite uma nova chave.');
    }
    const inicio = d.inicioEm || t, expira = nucleo.calcularExpiracao(d.modo, d.valor, inicio);
    if (expira <= t) return falha('expirada', 'Esta chave já está expirada: o prazo configurado pelo administrador terminou em ' + fmt(expira) + '.');

    if (d.substitui && !e.revogadas.includes(d.substitui)) e.revogadas.push(d.substitui);   // renovação cancela a chave anterior
    e.licenca = { id: d.id, token: nucleo_limpo(texto), ativadaEm: t };
    e.usadas[d.id] = { ativadaEm: t, expiraEm: expira };
    e.vistoEm = Math.max(e.vistoEm || 0, t);
    salvar(e);
    const a = avaliar();
    return aceita({ tipo: 'licenca', mensagem: a.ok ? 'Sistema ativado com sucesso!' : 'Chave aceita. ' + a.motivo });
  }
  const nucleo_limpo = t => { const r = String(t || '').normalize('NFKC').replace(/[\s\u200B-\u200D\uFEFF"'“”‘’`<>()\[\]]/g, ''); return r.toUpperCase(); };
  // "ok" = chave aceita; "licencaOk" = acesso liberado agora (pode ser falso se a licença só começa mais tarde)
  const aceita = extra => { const a = avaliar(); return Object.assign({}, a, extra, { ok: true, licencaOk: a.ok }); };

  return { avaliar, ativar, tocar, SOFTWARE, idMaquina: maquina, _recarregar: () => atual(true) };
}

// ---- integração com o servidor Express ----
function registrarRotas(app, gestor, opc = {}) {
  const locais = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  for (const lista of Object.values(os.networkInterfaces())) for (const i of lista || []) locais.add(i.address);
  const ehLocal = req => locais.has(req.socket.remoteAddress);
  const falhas = [];

  app.get('/api/licenca/status', (req, res) => { gestor.tocar(); res.json(Object.assign({}, gestor.avaliar(), { podeAtivar: ehLocal(req) })); });
  app.post('/api/licenca/ativar', (req, res) => {
    if (!ehLocal(req)) return res.status(403).json({ ok: false, codigo: 'remoto', motivo: 'A ativação deve ser feita no computador onde o sistema está instalado.' });
    const t = Date.now(); while (falhas.length && t - falhas[0] > 60000) falhas.shift();
    if (falhas.length >= 8) return res.status(429).json({ ok: false, codigo: 'limite', motivo: 'Muitas tentativas. Aguarde 1 minuto e tente novamente.' });
    const r = gestor.ativar(String((req.body && req.body.chave) || '').slice(0, 2000));
    if (!r.ok) { falhas.push(t); return res.status(400).json(r); }
    if (r.ok && opc.aoAtivar) { try { opc.aoAtivar(r); } catch (e) {} }
    res.json(r);
  });
  // Bloqueio: nenhuma rota da API funciona sem licença válida (os dados continuam intactos no disco)
  app.use('/api', (req, res, next) => {
    const a = gestor.avaliar();
    if (a.ok) { gestor.tocar(); return next(); }
    res.status(403).json({ erro: a.motivo, licenca: a });
  });
}

module.exports = { criarGestor, registrarRotas, SOFTWARE };
