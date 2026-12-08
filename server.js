const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const QRCode = require('qrcode');
const os = require('os');
// Envio pelo WhatsApp Web só liga se USAR_WEB=1 (padrão: modo celular)
const USAR_WEB = process.env.USAR_WEB === '1';
const { Client, LocalAuth } = USAR_WEB ? require('whatsapp-web.js') : {};

const db = new DatabaseSync('dados.db');
db.exec(`
CREATE TABLE IF NOT EXISTS contatos(id INTEGER PRIMARY KEY, nome TEXT, telefone TEXT UNIQUE, cnpj TEXT,
  status TEXT DEFAULT 'pendente', enviado_em TEXT, erro TEXT, perfil_envio TEXT);
CREATE TABLE IF NOT EXISTS config(chave TEXT PRIMARY KEY, valor TEXT);`);
if (!db.prepare('PRAGMA table_info(contatos)').all().some(c => c.name === 'cnpj')) db.exec('ALTER TABLE contatos ADD COLUMN cnpj TEXT');
if (!db.prepare('PRAGMA table_info(contatos)').all().some(c => c.name === 'perfil_envio')) db.exec('ALTER TABLE contatos ADD COLUMN perfil_envio TEXT');
const getCfg = (k, d) => { const r = db.prepare('SELECT valor FROM config WHERE chave=?').get(k); return r ? r.valor : d; };
const setCfg = (k, v) => db.prepare('INSERT INTO config VALUES(?,?) ON CONFLICT(chave) DO UPDATE SET valor=excluded.valor').run(k, String(v));

// ===== LICENÇA (KEYGEN) — validação offline com chave pública; ver pasta licenca/ =====
const Licenca = require('./licenca/licenca');
const licenca = Licenca.criarGestor({ armazenamentoExtra: { ler: () => getCfg('licenca_estado', null), gravar: v => setCfg('licenca_estado', v) } });
const MSG_PAUSA_LICENCA = 'Disparos pausados: licença ';

let falhas = 0, tela = null;
let estado = 'iniciando', qr = null, rodando = false, timer = null, erroWA = '', wa = null, reiniciando = false;

// Evita que o servidor feche sozinho por erros do navegador/WhatsApp
process.on('unhandledRejection', e => { erroWA = String((e && e.message) || e); console.error(e); });
process.on('uncaughtException', e => { erroWA = String((e && e.message) || e); console.error(e); });

function criarCliente() {
  wa = new Client({ authStrategy: new LocalAuth(), authTimeoutMs: 300000, puppeteer: { headless: process.env.VER_NAVEGADOR !== '1', args: ['--no-sandbox'], executablePath: process.env.CHROME_PATH || undefined, protocolTimeout: 180000 } });
  wa.on('qr', async q => { qr = await QRCode.toDataURL(q); estado = 'aguardando_qr'; });
  wa.on('ready', () => {
    qr = null; estado = 'conectado'; erroWA = ''; falhas = 0; tela = null; console.log('WhatsApp conectado');
    wa.getWWebVersion().then(v => console.log('Versão do WhatsApp Web:', v)).catch(() => {});
  });
  wa.on('auth_failure', m => { erroWA = 'Falha de autenticação: ' + m; if (rodando) { parar(); erroWA = 'Disparos pausados por falha de autenticação do WhatsApp principal. Verifique a conta antes de retomar.'; } reiniciar(); });
  wa.on('disconnected', r => { erroWA = 'WhatsApp desconectou (' + r + '). Reconectando…'; if (rodando && String(r) === 'LOGOUT') { parar(); erroWA = 'Disparos pausados porque o WhatsApp principal saiu da conta (logout). Reconecte e verifique o status antes de retomar.'; } reiniciar(); });
  wa.on('message', m => {   // quem responder "SAIR" sai da lista
    if (!m.fromMe && /^\s*sair\s*$/i.test(m.body)) {
      db.prepare("UPDATE contatos SET status='descadastrado' WHERE telefone=?").run(m.from.replace('@c.us', ''));
    }
  });
  wa.on('message_create', m => {
    // O painel de conversas consulta o histórico diretamente do WhatsApp.
    // Este evento fica reservado para futuras notificações em tempo real.
  });
  wa.initialize().catch(e => { erroWA = 'Erro ao iniciar: ' + e.message; console.error('Erro ao iniciar:', e); reiniciar(); });
}
async function reiniciar() {
  if (reiniciando) return;
  reiniciando = true; qr = null; tela = null; estado = 'iniciando';
  try { await wa.destroy(); } catch (e) {}
  setTimeout(() => { reiniciando = false; criarCliente(); }, Math.min(5000 * ++falhas, 60000));
}
// Foto da tela do WhatsApp Web, para escanear o QR pelo painel mesmo que a biblioteca não o detecte
async function capturarTela() {
  if (!USAR_WEB || reiniciando || !wa || !wa.pupPage) return;
  if (estado === 'conectado') { tela = null; return; }
  try {
    let el = null;
    for (const e of await wa.pupPage.$$('canvas')) { const bb = await e.boundingBox(); if (bb && bb.width >= 150) { el = e; break; } }
    if (!el) { tela = null; return; }
    tela = 'data:image/png;base64,' + await el.screenshot({ type: 'png', encoding: 'base64' });
    if (estado === 'iniciando') estado = 'aguardando_qr';
  } catch (e) {}
}
setInterval(capturarTela, 3000);

if (USAR_WEB) criarCliente(); else estado = 'celular';

const enviadosHoje = () => db.prepare(
  "SELECT COUNT(*) n FROM contatos WHERE status='enviado' AND date(enviado_em,'localtime')=date('now','localtime')").get().n;
const montar = c => getCfg('script', 'Olá, {nome}!')
  .replace(/{nome}/g, c.nome || '').replace(/{cnpj}/g, c.cnpj || '').replace(/{data}/g, new Date().toLocaleDateString('pt-BR'));

let semConfirmacao = 0;
let ultimoPerfilEnvio = 0;
// Confirmação vinculada à sessão que realizou o envio.
async function confirmado(cliente, m) {
  await new Promise(r => setTimeout(r, 8000));
  try { const x = await cliente.getMessageById(m.id._serialized); console.log('ack depois de 8s:', x && x.ack); return !x || x.ack === undefined || x.ack > 0; } catch (e) { return true; }
}

// Lista somente sessões efetivamente conectadas. A sessão principal também participa do rodízio.
function sessoesDisponiveis() {
  const lista = [];
  if (USAR_WEB && estado === 'conectado' && wa) lista.push({ id: 0, nome: 'WhatsApp principal', client: wa, runtime: null });
  for (const p of db.prepare('SELECT id,nome FROM perfis ORDER BY id').all()) {
    const rt = rtDe(p.id);
    if (rt.estado === 'conectado' && rt.client) lista.push({ id: p.id, nome: p.nome, client: rt.client, runtime: rt });
  }
  return lista;
}
function proximaSessao() {
  const lista = sessoesDisponiveis();
  if (!lista.length) return null;
  const idx = lista.findIndex(x => x.id > ultimoPerfilEnvio);
  const escolhida = lista[idx >= 0 ? idx : 0];
  ultimoPerfilEnvio = escolhida.id;
  return escolhida;
}

async function proximo() {
  if (!rodando) return;
  const lic = licenca.avaliar();
  if (!lic.ok) { parar(); erroWA = MSG_PAUSA_LICENCA + 'indisponível (' + lic.codigo + '). Insira uma chave válida e clique em Iniciar envio novamente. Os contatos pendentes foram mantidos.'; return; }
  if (!USAR_WEB) { timer = setTimeout(proximo, 30000); return; }
  if (enviadosHoje() >= +getCfg('limite', 40)) { timer = setTimeout(proximo, 30000); return; }
  const c = db.prepare("SELECT * FROM contatos WHERE status='pendente' ORDER BY id LIMIT 1").get();
  if (!c) { rodando = false; return; }

  // Se um chip estiver temporariamente sem conexão, outro chip conectado assume o próximo cliente.
  // Não há troca automática diante de logout, falha de autenticação, restrição ou bloqueio.
  const sessao = proximaSessao();
  if (!sessao) { timer = setTimeout(proximo, 15000); return; }
  let id;
  try {
    id = await sessao.client.getNumberId(c.telefone);
  } catch (e) {
    // A consulta do destinatário ainda não enviou mensagem: se a sessão caiu,
    // mantém o contato pendente e deixa outro chip conectado assumir.
    const rt = sessao.runtime;
    const aindaConectado = sessao.id === 0 ? estado === 'conectado' : !!(rt && rt.estado === 'conectado' && rt.client);
    if (!aindaConectado) { timer = setTimeout(proximo, 1000); return; }
    db.prepare("UPDATE contatos SET status='erro', erro=?, enviado_em=datetime('now'), perfil_envio=? WHERE id=?").run('Falha ao validar o número: ' + String(e.message || e), sessao.nome, c.id);
    timer = setTimeout(proximo, 1000);
    return;
  }
  if (!id) {
    db.prepare("UPDATE contatos SET status='erro', erro='número sem WhatsApp', enviado_em=datetime('now'), perfil_envio=? WHERE id=?").run(sessao.nome, c.id);
  } else {
    try {
      const m = await sessao.client.sendMessage(id._serialized, montar(c));
      if (await confirmado(sessao.client, m)) {
        semConfirmacao = 0;
        db.prepare("UPDATE contatos SET status='enviado', enviado_em=datetime('now'), perfil_envio=?, erro=NULL WHERE id=?").run(sessao.nome, c.id);
      } else {
        db.prepare("UPDATE contatos SET status='erro', erro='sem confirmação do WhatsApp', enviado_em=datetime('now'), perfil_envio=? WHERE id=?").run(sessao.nome, c.id);
        parar();
        erroWA = '⚠️ O WhatsApp não confirmou o envio. Todos os disparos foram pausados para evitar duplicidade ou contornar possível restrição. Verifique a conta e o status no WhatsApp.';
        return;
      }
    } catch (e) {
      // O envio pode ter sido entregue apesar da falha; não repete em outro chip.
      db.prepare("UPDATE contatos SET status='erro', erro=?, enviado_em=datetime('now'), perfil_envio=? WHERE id=?").run('Resultado incerto; confira a conversa antes de tentar novamente. ' + String(e.message || e), sessao.nome, c.id);
      parar();
      erroWA = 'Envio pausado por falha durante a transmissão. Confira se a mensagem chegou antes de reenfileirar; não haverá troca automática de chip após uma tentativa incerta.';
      return;
    }
  }
  const min = +getCfg('min', 20), max = +getCfg('max', 60);
  timer = setTimeout(proximo, (min + Math.random() * (max - min)) * 1000);
}
function parar() { rodando = false; clearTimeout(timer); }

function ipLocal() {
  const t = Object.values(os.networkInterfaces()).flat().filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address);
  return t.find(a => a.startsWith('192.168.')) || t.find(a => a.startsWith('10.')) || t[0] || 'localhost';
}
const celularUrl = `http://${ipLocal()}:3000/celular.html`;
let celularQr = null;
QRCode.toDataURL(celularUrl).then(q => { celularQr = q; });

const app = express();
app.use(express.json());
app.use(express.static('public'));
Licenca.registrarRotas(app, licenca, { aoAtivar: () => { if (String(erroWA).startsWith(MSG_PAUSA_LICENCA)) erroWA = ''; } });
setInterval(() => licenca.tocar(), 30000).unref();

app.get('/api/status', (req, res) => {
  const c = db.prepare('SELECT status, COUNT(*) n FROM contatos GROUP BY status').all();
  res.json({ estado, qr, rodando, erro: erroWA, modo: USAR_WEB ? 'web' : 'celular', celularUrl, celularQr, tela, hoje: enviadosHoje(), contagem: Object.fromEntries(c.map(x => [x.status, x.n])),
    chipsConectados: sessoesDisponiveis().length, script: getCfg('script', 'Olá, {nome}!'), limite: +getCfg('limite', 40), min: +getCfg('min', 20), max: +getCfg('max', 60) });
});
// Caixa de entrada: usa a MESMA sessão autenticada pelo QR Code do disparador.
function exigirWhatsApp(res) {
  if (!USAR_WEB) { res.status(409).json({ erro: 'Inicie o sistema pelo iniciar.bat para ativar a conexão WhatsApp Web.' }); return false; }
  if (estado !== 'conectado' || !wa) { res.status(503).json({ erro: 'WhatsApp ainda não está conectado.' }); return false; }
  return true;
}
app.get('/api/conversas', async (req, res) => {
  if (!exigirWhatsApp(res)) return;
  try {
    const chats = await wa.getChats();
    const lista = chats
      .filter(c => c && c.id && !c.isStatus)
      .map(c => ({
        id: c.id._serialized,
        nome: c.name || c.pushname || c.id.user || 'Contato',
        telefone: c.id.user || '',
        naoLidas: c.unreadCount || 0,
        ultimaMensagem: c.lastMessage ? (c.lastMessage.body || (c.lastMessage.type === 'image' ? '📷 Imagem' : 'Mensagem')) : '',
        horario: c.timestamp || 0
      }))
      .sort((a,b) => b.horario - a.horario);
    res.json({ conversas: lista });
  } catch (e) { res.status(500).json({ erro: 'Não foi possível carregar as conversas: ' + e.message }); }
});
app.get('/api/conversas/mensagens', async (req, res) => {
  if (!exigirWhatsApp(res)) return;
  const chatId = String(req.query.chatId || '');
  if (!chatId || chatId.length > 180 || !/^[0-9A-Za-z@._:-]+$/.test(chatId)) return res.status(400).json({ erro: 'Conversa inválida.' });
  try {
    const chat = await wa.getChatById(chatId);
    if (!chat) return res.status(404).json({ erro: 'Conversa não encontrada.' });
    const mensagens = await chat.fetchMessages({ limit: 60 });
    res.json({ mensagens: mensagens.map(m => ({
      id: m.id && m.id._serialized,
      deMim: !!m.fromMe,
      texto: m.body || (m.type === 'image' ? '📷 Imagem' : m.type === 'ptt' || m.type === 'audio' ? '🎤 Áudio' : m.type === 'video' ? '🎥 Vídeo' : m.type === 'document' ? '📎 Documento' : '[' + (m.type || 'mensagem') + ']'),
      horario: m.timestamp || 0,
      tipo: m.type || 'chat'
    })) });
  } catch (e) { res.status(500).json({ erro: 'Não foi possível abrir esta conversa: ' + e.message }); }
});
app.post('/api/conversas/enviar', async (req, res) => {
  if (!exigirWhatsApp(res)) return;
  const chatId = String(req.body.chatId || ''), texto = String(req.body.texto || '').trim();
  if (!chatId || chatId.length > 180 || !/^[0-9A-Za-z@._:-]+$/.test(chatId)) return res.status(400).json({ erro: 'Conversa inválida.' });
  if (!texto || texto.length > 4000) return res.status(400).json({ erro: 'Digite uma mensagem de até 4.000 caracteres.' });
  try {
    const chat = await wa.getChatById(chatId);
    if (!chat) return res.status(404).json({ erro: 'Conversa não encontrada.' });
    const enviada = await chat.sendMessage(texto);
    res.json({ ok: true, id: enviada.id && enviada.id._serialized });
  } catch (e) { res.status(500).json({ erro: 'Falha ao enviar mensagem: ' + e.message }); }
});

app.get('/api/listas', (req, res) => {
  const q = '%' + String(req.query.q || '').trim() + '%';
  const fila = db.prepare("SELECT nome, telefone, cnpj, perfil_envio FROM contatos WHERE status='pendente' AND (nome LIKE ? OR telefone LIKE ? OR cnpj LIKE ?) ORDER BY id LIMIT 200").all(q, q, q);
  const historico = db.prepare("SELECT nome, telefone, cnpj, status, enviado_em, erro, perfil_envio FROM contatos WHERE status!='pendente' AND (nome LIKE ? OR telefone LIKE ? OR cnpj LIKE ?) ORDER BY COALESCE(enviado_em,'') DESC, id DESC LIMIT 200").all(q, q, q);
  res.json({ fila, historico });
});
app.post('/api/contatos', (req, res) => {
  const ins = db.prepare('INSERT OR IGNORE INTO contatos(nome,telefone,cnpj) VALUES(?,?,?)'); let n = 0;
  for (const l of String(req.body.texto || '').split('\n')) {
    const [nome, tel, cnpj] = l.split(/[;,\t]/);
    let t = (tel || '').replace(/\D/g, '');
    if (t.length < 10) continue;
    if (t.length <= 11) t = '55' + t;
    n += ins.run((nome || '').trim(), t, String(cnpj || '').trim()).changes;
  }
  res.json({ adicionados: n });
});
app.post('/api/config', (req, res) => {
  for (const k of ['script', 'limite', 'min', 'max']) if (req.body[k] !== undefined) setCfg(k, req.body[k]);
  res.json({ ok: 1 });
});
app.post('/api/reenfileirar', (req, res) => {
  db.prepare("UPDATE contatos SET status='pendente', erro=NULL WHERE status='erro'").run(); res.json({ ok: 1 });
});
app.post('/api/limpar', (req, res) => {
  const onde = req.body.o === 'historico' ? "status!='pendente'" : "status='pendente'";
  res.json({ apagados: db.prepare('DELETE FROM contatos WHERE ' + onde).run().changes });
});
app.get('/api/estatisticas', (req, res) => {
  res.json({ dias: db.prepare("SELECT date(enviado_em,'localtime') d, COUNT(*) n FROM contatos WHERE status='enviado' AND enviado_em IS NOT NULL GROUP BY d ORDER BY d DESC LIMIT 7").all() });
});
app.get('/api/proximo', (req, res) => {
  const hoje = enviadosHoje(), limite = +getCfg('limite', 40);
  const pendentes = db.prepare("SELECT COUNT(*) n FROM contatos WHERE status='pendente'").get().n;
  const base = { hoje, limite, pendentes, min: +getCfg('min', 20), max: +getCfg('max', 60) };
  if (hoje >= limite) return res.json({ ...base, limiteAtingido: true });
  const c = db.prepare("SELECT * FROM contatos WHERE status='pendente' ORDER BY id LIMIT 1").get();
  if (!c) return res.json({ ...base, vazio: true });
  res.json({ ...base, contato: { id: c.id, nome: c.nome, telefone: c.telefone, texto: montar(c) } });
});
app.post('/api/marcar', (req, res) => {
  const id = Number(req.body.id), r = req.body.r;
  if (r === 'enviado') db.prepare("UPDATE contatos SET status='enviado', enviado_em=datetime('now') WHERE id=?").run(id);
  else db.prepare("UPDATE contatos SET status='erro', erro=?, enviado_em=datetime('now') WHERE id=?").run(r === 'semzap' ? 'sem WhatsApp' : 'pulado', id);
  res.json({ ok: 1 });
});
app.post('/api/iniciar', (req, res) => { if (!rodando) { rodando = true; proximo(); } res.json({ ok: 1 }); });
app.post('/api/parar', (req, res) => { parar(); res.json({ ok: 1 }); });

// =====================================================================
// PERFIS (vários chips) — PARTE ACRESCENTADA. Não altera o disparador
// principal acima: cada perfil tem a sua própria sessão do WhatsApp Web,
// com login salvo em .wwebjs_auth/session-perfil-<id>
// =====================================================================
const fs = require('fs');
const path = require('path');

db.exec(`CREATE TABLE IF NOT EXISTS perfis(id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT NOT NULL, telefone TEXT NOT NULL UNIQUE,
  metodo TEXT DEFAULT 'qr', ja_conectou INTEGER DEFAULT 0, criado_em TEXT DEFAULT CURRENT_TIMESTAMP);`);

const MAX_PERFIS = +process.env.MAX_PERFIS || 10;   // cada perfil abre um navegador próprio (consome memória)
const perfisRT = new Map();                          // id -> estado em memória de cada perfil
const rtDe = id => {
  if (!perfisRT.has(id)) perfisRT.set(id, { client: null, estado: 'parado', qr: null, tela: null, codigo: null, erro: '', numero: '', falhas: 0, ocupado: false, metodo: 'qr' });
  return perfisRT.get(id);
};
const normTel = v => { let t = String(v || '').replace(/\D/g, ''); if (t.length >= 10 && t.length <= 11) t = '55' + t; return t; };
const existePerfil = id => !!db.prepare('SELECT 1 FROM perfis WHERE id=?').get(id);

async function pararPerfil(id) {
  const rt = rtDe(id), c = rt.client;
  rt.client = null; rt.qr = null; rt.tela = null; rt.codigo = null;
  if (c) { try { await c.destroy(); } catch (e) {} }
}

async function iniciarPerfil(id, metodo) {
  if (!USAR_WEB) return;
  const p = db.prepare('SELECT * FROM perfis WHERE id=?').get(id);
  if (!p) return;
  const rt = rtDe(id);
  if (rt.ocupado) return;
  rt.ocupado = true;
  try {
    await pararPerfil(id);
    rt.metodo = metodo === 'numero' ? 'numero' : 'qr';
    rt.estado = 'iniciando'; rt.erro = ''; rt.numero = '';
    const opts = {
      authStrategy: new LocalAuth({ clientId: 'perfil-' + id }),
      authTimeoutMs: 300000,
      puppeteer: { headless: process.env.VER_NAVEGADOR !== '1', args: ['--no-sandbox'], executablePath: process.env.CHROME_PATH || undefined, protocolTimeout: 180000 }
    };
    // Conexão por número: o WhatsApp gera um código de 8 caracteres para digitar no celular
    if (rt.metodo === 'numero') opts.pairWithPhoneNumber = { phoneNumber: p.telefone, showNotification: true };
    const c = new Client(opts);
    rt.client = c;

    c.on('qr', async q => { if (rt.client !== c) return; rt.qr = await QRCode.toDataURL(q); rt.estado = 'aguardando_qr'; });
    c.on('code', code => { if (rt.client !== c) return; rt.codigo = code; rt.estado = 'aguardando_codigo'; });
    c.on('authenticated', () => { if (rt.client !== c) return; rt.qr = null; rt.tela = null; rt.codigo = null; rt.estado = 'autenticando'; });
    c.on('ready', () => {
      if (rt.client !== c) return;
      rt.qr = null; rt.tela = null; rt.codigo = null; rt.estado = 'conectado'; rt.erro = ''; rt.falhas = 0;
      rt.numero = (c.info && c.info.wid && c.info.wid.user) || '';
      db.prepare('UPDATE perfis SET ja_conectou=1 WHERE id=?').run(id);
      console.log('Perfil conectado:', p.nome, rt.numero);
    });
    c.on('auth_failure', async m => {
      if (rt.client !== c) return;
      rt.erro = 'Falha de autenticação: ' + m; await pararPerfil(id); rt.estado = 'erro'; if (rodando) { parar(); erroWA = 'Disparos pausados: um chip apresentou falha de autenticação. Verifique a conta antes de retomar.'; }
    });
    c.on('disconnected', async r => {
      if (rt.client !== c) return;
      await pararPerfil(id);
      if (String(r) === 'LOGOUT' || rt.falhas >= 5) { rt.estado = 'desconectado'; rt.erro = 'O chip foi desconectado (' + r + '). Conecte de novo.'; if (rodando) { parar(); erroWA = 'Disparos pausados porque um chip saiu da conta ou acumulou falhas de conexão. Verifique a conta antes de retomar.'; } return; }
      rt.estado = 'reconectando'; rt.erro = 'Conexão perdida. Reconectando…';
      setTimeout(() => { if (rt.estado === 'reconectando' && !rt.client && existePerfil(id)) iniciarPerfil(id, 'qr'); }, 5000 * ++rt.falhas);
    });
    c.on('message', m => {   // quem responder "SAIR" para qualquer chip sai da lista
      if (!m.fromMe && /^\s*sair\s*$/i.test(m.body)) {
        db.prepare("UPDATE contatos SET status='descadastrado' WHERE telefone=?").run(m.from.replace('@c.us', ''));
      }
    });
    c.initialize().catch(async e => {
      if (rt.client !== c) return;
      rt.erro = 'Erro ao iniciar: ' + e.message; console.error('Erro no perfil', id, e);
      await pararPerfil(id); rt.estado = 'erro';
    });
  } finally { rt.ocupado = false; }
}

// Foto do QR Code na tela do WhatsApp Web (mesma ideia do chip principal), para o caso da biblioteca não entregar o QR
let capturandoPerfis = false;
setInterval(async () => {
  if (!USAR_WEB || capturandoPerfis) return;
  capturandoPerfis = true;
  try {
    for (const [, rt] of perfisRT) {
      const c = rt.client;
      if (!c || !c.pupPage || rt.metodo !== 'qr' || !['iniciando', 'aguardando_qr'].includes(rt.estado)) continue;
      try {
        let el = null;
        for (const e of await c.pupPage.$$('canvas')) { const bb = await e.boundingBox(); if (bb && bb.width >= 150) { el = e; break; } }
        if (!el) { rt.tela = null; continue; }
        rt.tela = 'data:image/png;base64,' + await el.screenshot({ type: 'png', encoding: 'base64' });
        if (rt.estado === 'iniciando') rt.estado = 'aguardando_qr';
      } catch (e) {}
    }
  } finally { capturandoPerfis = false; }
}, 3000);

// Ao ligar o sistema, religa (sem pedir QR de novo) os perfis que já foram conectados antes
if (USAR_WEB) {
  db.prepare('SELECT id FROM perfis WHERE ja_conectou=1 ORDER BY id').all()
    .forEach((p, i) => setTimeout(() => iniciarPerfil(p.id, 'qr'), 10000 + i * 6000));
}

const visaoPerfil = p => {
  const rt = rtDe(p.id), conectado = rt.estado === 'conectado';
  return { id: p.id, nome: p.nome, telefone: p.telefone, metodo: p.metodo, estado: rt.estado, erro: rt.erro,
    numeroConectado: rt.numero, qr: conectado ? null : (rt.qr || rt.tela), codigo: conectado ? null : rt.codigo, jaConectou: !!p.ja_conectou };
};
function exigirWeb(res) {
  if (!USAR_WEB) { res.status(409).json({ erro: 'Inicie o sistema pelo iniciar.bat para usar os perfis (WhatsApp Web).' }); return false; }
  return true;
}
function perfilDe(req, res) {
  const id = Number(req.params.id);
  const p = Number.isInteger(id) ? db.prepare('SELECT * FROM perfis WHERE id=?').get(id) : null;
  if (!p) { res.status(404).json({ erro: 'Perfil não encontrado.' }); return null; }
  return p;
}
function clienteConectado(p, res) {
  const rt = rtDe(p.id);
  if (rt.estado !== 'conectado' || !rt.client) { res.status(503).json({ erro: 'Este chip ainda não está conectado.' }); return null; }
  return rt.client;
}
const chatIdOk = s => s && s.length <= 180 && /^[0-9A-Za-z@._:-]+$/.test(s);

app.get('/api/perfis', (req, res) => {
  res.json({ web: USAR_WEB, max: MAX_PERFIS, perfis: db.prepare('SELECT * FROM perfis ORDER BY id').all().map(visaoPerfil) });
});
app.post('/api/perfis', (req, res) => {
  if (!exigirWeb(res)) return;
  const nome = String(req.body.nome || '').trim().slice(0, 60), tel = normTel(req.body.telefone);
  const metodo = req.body.metodo === 'numero' ? 'numero' : 'qr';
  if (!nome) return res.status(400).json({ erro: 'Digite um nome para o perfil.' });
  if (tel.length < 12 || tel.length > 14) return res.status(400).json({ erro: 'Digite o número com DDD, por exemplo 75 99999-9999.' });
  if (db.prepare('SELECT COUNT(*) n FROM perfis').get().n >= MAX_PERFIS) return res.status(400).json({ erro: 'Limite de ' + MAX_PERFIS + ' perfis atingido.' });
  try {
    const r = db.prepare('INSERT INTO perfis(nome,telefone,metodo) VALUES(?,?,?)').run(nome, tel, metodo);
    const id = Number(r.lastInsertRowid);
    iniciarPerfil(id, metodo);
    res.json({ ok: true, id });
  } catch (e) {
    if (/UNIQUE/i.test(String(e.message))) return res.status(400).json({ erro: 'Já existe um perfil com esse número.' });
    res.status(500).json({ erro: 'Não foi possível criar o perfil: ' + e.message });
  }
});
app.post('/api/perfis/:id/conectar', (req, res) => {
  if (!exigirWeb(res)) return;
  const p = perfilDe(req, res); if (!p) return;
  const rt = rtDe(p.id), metodo = req.body.metodo === 'numero' ? 'numero' : 'qr';
  if (rt.estado === 'conectado') return res.json({ ok: true });
  db.prepare('UPDATE perfis SET metodo=? WHERE id=?').run(metodo, p.id);
  rt.falhas = 0;
  iniciarPerfil(p.id, metodo);
  res.json({ ok: true });
});
app.post('/api/perfis/:id/desligar', async (req, res) => {
  const p = perfilDe(req, res); if (!p) return;
  await pararPerfil(p.id); rtDe(p.id).estado = 'parado'; rtDe(p.id).erro = '';
  res.json({ ok: true });
});
app.post('/api/perfis/:id/excluir', async (req, res) => {
  const p = perfilDe(req, res); if (!p) return;
  await pararPerfil(p.id);
  db.prepare('DELETE FROM perfis WHERE id=?').run(p.id);
  perfisRT.delete(p.id);
  const pasta = path.join(process.cwd(), '.wwebjs_auth', 'session-perfil-' + p.id);
  const apagar = () => { try { fs.rmSync(pasta, { recursive: true, force: true }); } catch (e) {} };
  apagar(); setTimeout(apagar, 4000);   // 2ª tentativa: o Windows pode demorar a soltar os arquivos do navegador
  res.json({ ok: true });
});

// Conversas de cada chip (mesma lógica da caixa de entrada principal, mas na sessão do perfil)
app.get('/api/perfis/:id/conversas', async (req, res) => {
  const p = perfilDe(req, res); if (!p) return;
  const c = clienteConectado(p, res); if (!c) return;
  try {
    const chats = await c.getChats();
    const lista = chats.filter(x => x && x.id && !x.isStatus).map(x => ({
      id: x.id._serialized,
      nome: x.name || x.pushname || x.id.user || 'Contato',
      telefone: x.id.user || '',
      naoLidas: x.unreadCount || 0,
      ultimaMensagem: x.lastMessage ? (x.lastMessage.body || (x.lastMessage.type === 'image' ? '📷 Imagem' : 'Mensagem')) : '',
      horario: x.timestamp || 0
    })).sort((a, b) => b.horario - a.horario);
    res.json({ conversas: lista });
  } catch (e) { res.status(500).json({ erro: 'Não foi possível carregar as conversas: ' + e.message }); }
});
app.get('/api/perfis/:id/mensagens', async (req, res) => {
  const p = perfilDe(req, res); if (!p) return;
  const c = clienteConectado(p, res); if (!c) return;
  const chatId = String(req.query.chatId || '');
  if (!chatIdOk(chatId)) return res.status(400).json({ erro: 'Conversa inválida.' });
  try {
    const chat = await c.getChatById(chatId);
    if (!chat) return res.status(404).json({ erro: 'Conversa não encontrada.' });
    const mensagens = await chat.fetchMessages({ limit: 60 });
    res.json({ mensagens: mensagens.map(m => ({
      id: m.id && m.id._serialized,
      deMim: !!m.fromMe,
      texto: m.body || (m.type === 'image' ? '📷 Imagem' : m.type === 'ptt' || m.type === 'audio' ? '🎤 Áudio' : m.type === 'video' ? '🎥 Vídeo' : m.type === 'document' ? '📎 Documento' : '[' + (m.type || 'mensagem') + ']'),
      horario: m.timestamp || 0,
      tipo: m.type || 'chat'
    })) });
  } catch (e) { res.status(500).json({ erro: 'Não foi possível abrir esta conversa: ' + e.message }); }
});
app.post('/api/perfis/:id/enviar', async (req, res) => {
  const p = perfilDe(req, res); if (!p) return;
  const c = clienteConectado(p, res); if (!c) return;
  const chatId = String(req.body.chatId || ''), texto = String(req.body.texto || '').trim();
  if (!chatIdOk(chatId)) return res.status(400).json({ erro: 'Conversa inválida.' });
  if (!texto || texto.length > 4000) return res.status(400).json({ erro: 'Digite uma mensagem de até 4.000 caracteres.' });
  try {
    const chat = await c.getChatById(chatId);
    if (!chat) return res.status(404).json({ erro: 'Conversa não encontrada.' });
    const enviada = await chat.sendMessage(texto);
    res.json({ ok: true, id: enviada.id && enviada.id._serialized });
  } catch (e) { res.status(500).json({ erro: 'Falha ao enviar mensagem: ' + e.message }); }
});
// ===================== fim da parte de PERFIS =====================

app.listen(3000, '0.0.0.0', () => { console.log('Painel em http://localhost:3000'); console.log('Celular (mesma rede Wi-Fi):', celularUrl); });
