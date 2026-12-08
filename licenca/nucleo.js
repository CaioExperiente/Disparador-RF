'use strict';
// =====================================================================
// NÚCLEO DO KEYGEN — o MESMO arquivo existe no gerador (KEYGEN_ADMIN) e no
// aplicativo (licenca/nucleo.js). Aqui ficam o formato da chave, a assinatura
// Ed25519 e o cálculo de validade. A chave PRIVADA nunca aparece neste arquivo:
// ela só é recebida como parâmetro pelo gerador do administrador.
// =====================================================================
const crypto = require('node:crypto');

const DOMINIO = Buffer.from('KEYGEN-DISPARO-WHATSAPP-v1|');
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // sem I, O, 0, 1 (evita confusão ao digitar)
const MODO = { MINUTOS: 1, HORAS: 2, DIAS: 3, MESES: 4, DATA_FIXA: 5 };
const TIPO = { LICENCA: 1, REVOGACAO: 2 };
const F_INICIO = 1, F_MAQUINA = 2, F_SUBSTITUI = 4;

function b32(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += ALFABETO[(val >>> (bits - 5)) & 31]; bits -= 5; }
    val &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALFABETO[(val << (5 - bits)) & 31];
  return out;
}
function desb32(str) {
  let bits = 0, val = 0; const out = [];
  for (const ch of str) {
    const i = ALFABETO.indexOf(ch); if (i < 0) return null;
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
    val &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}
const agrupar = (raw, n) => raw.match(new RegExp('.{1,' + n + '}', 'g')).join('-');
const limpar = t => String(t || '').normalize('NFKC').replace(/[\s\u200B-\u200D\uFEFF"'“”‘’`<>()\[\]]/g, '').replace(/-/g, '').toUpperCase();
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(Math.floor(n) >>> 0); return b; };
const idBuf = id => Buffer.isBuffer(id) ? id : Buffer.from(String(id), 'hex');

// ---- ID do computador (opcional na chave): 12 hex = 6 bytes ----
function lerMaquinaId(txt) {
  const h = String(txt || '').replace(/[^0-9a-fA-F]/g, '');
  return h.length === 12 ? Buffer.from(h, 'hex') : null;
}
const formatarMaquinaId = buf => agrupar(Buffer.from(buf).toString('hex').toUpperCase(), 4);

// ---- Validade ----
function somarMeses(ms, n) {                // meses de calendário; 31/jan + 1 mês = último dia de fev.
  const d = new Date(ms), dia = d.getDate();
  d.setDate(1); d.setMonth(d.getMonth() + n);
  const ultimo = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(dia, ultimo));
  return d.getTime();
}
function calcularExpiracao(modo, valor, inicioMs) {
  switch (modo) {
    case MODO.MINUTOS: return inicioMs + valor * 60000;
    case MODO.HORAS: return inicioMs + valor * 3600000;
    case MODO.DIAS: return inicioMs + valor * 86400000;
    case MODO.MESES: return somarMeses(inicioMs, valor);
    case MODO.DATA_FIXA: return valor * 1000;
    default: throw new Error('modo inválido');
  }
}
const NOME_MODO = { 1: 'minuto(s)', 2: 'hora(s)', 3: 'dia(s)', 4: 'mês(es)' };
function descreverPrazo(modo, valor, inicioMs) {
  const base = modo === MODO.DATA_FIXA ? 'até ' + new Date(valor * 1000).toLocaleString('pt-BR') : valor + ' ' + NOME_MODO[modo];
  return base + (inicioMs ? ' (a partir de ' + new Date(inicioMs).toLocaleString('pt-BR') + ')' : '');
}

// ---- Geração (somente no gerador do administrador) ----
function assinar(payload, chavePrivadaPem) {
  const sig = crypto.sign(null, Buffer.concat([DOMINIO, payload]), crypto.createPrivateKey(chavePrivadaPem));
  return 'KG-' + agrupar(b32(Buffer.concat([payload, sig])), 6);
}
function gerarChave(d, chavePrivadaPem) {
  const id = idBuf(d.id);
  if (id.length !== 8) throw new Error('id inválido');
  if (!Object.values(MODO).includes(d.modo) || !Number.isInteger(d.valor) || d.valor <= 0 || d.valor > 0xFFFFFFFF) throw new Error('prazo inválido');
  const flags = (d.inicioEm ? F_INICIO : 0) | (d.maquina ? F_MAQUINA : 0) | (d.substitui ? F_SUBSTITUI : 0);
  const p = [Buffer.from([TIPO.LICENCA]), id, u32(d.emitidaEm / 1000), Buffer.from([d.modo]), u32(d.valor), Buffer.from([flags])];
  if (d.inicioEm) p.push(u32(d.inicioEm / 1000));
  if (d.maquina) { if (d.maquina.length !== 6) throw new Error('ID do computador inválido'); p.push(d.maquina); }
  if (d.substitui) { const s = idBuf(d.substitui); if (s.length !== 8) throw new Error('id inválido'); p.push(s); }
  return assinar(Buffer.concat(p), chavePrivadaPem);
}
function gerarRevogacao(idAlvo, emitidaEmMs, chavePrivadaPem) {
  return assinar(Buffer.concat([Buffer.from([TIPO.REVOGACAO]), idBuf(idAlvo), u32(emitidaEmMs / 1000)]), chavePrivadaPem);
}

// ---- Verificação (aplicativo do cliente: só precisa da chave PÚBLICA) ----
function verificarChave(texto, chavePublicaPem) {
  let t = limpar(texto);
  if (!t.startsWith('KG')) return { ok: false, codigo: 'formato' };
  const bin = desb32(t.slice(2));
  if (!bin || bin.length < 13 + 64) return { ok: false, codigo: 'formato' };
  const payload = bin.subarray(0, bin.length - 64), sig = bin.subarray(bin.length - 64);
  let valido = false;
  try { valido = crypto.verify(null, Buffer.concat([DOMINIO, payload]), crypto.createPublicKey(chavePublicaPem), sig); } catch (e) { valido = false; }
  if (!valido) return { ok: false, codigo: 'assinatura' };
  const tipo = payload[0];
  if (tipo === TIPO.REVOGACAO) {
    if (payload.length !== 13) return { ok: false, codigo: 'formato' };
    return { ok: true, tipo: 'revogacao', dados: { id: payload.subarray(1, 9).toString('hex'), emitidaEm: payload.readUInt32BE(9) * 1000 } };
  }
  if (tipo !== TIPO.LICENCA || payload.length < 19) return { ok: false, codigo: 'formato' };
  const flags = payload[18]; let pos = 19;
  const d = { id: payload.subarray(1, 9).toString('hex'), emitidaEm: payload.readUInt32BE(9) * 1000, modo: payload[13], valor: payload.readUInt32BE(14), inicioEm: null, maquina: null, substitui: null };
  if (flags & F_INICIO) { d.inicioEm = payload.readUInt32BE(pos) * 1000; pos += 4; }
  if (flags & F_MAQUINA) { d.maquina = Buffer.from(payload.subarray(pos, pos + 6)); pos += 6; }
  if (flags & F_SUBSTITUI) { d.substitui = payload.subarray(pos, pos + 8).toString('hex'); pos += 8; }
  if (pos !== payload.length || !Object.values(MODO).includes(d.modo) || d.valor <= 0) return { ok: false, codigo: 'formato' };
  return { ok: true, tipo: 'licenca', dados: d };
}

// ---- Recibo de ativação (o cliente informa ao administrador; não concede nada) ----
function gerarRecibo(idHex, ativadaEmMs) {
  const corpo = Buffer.concat([idBuf(idHex), u32(ativadaEmMs / 1000)]);
  const ck = crypto.createHash('sha256').update('RC|').update(corpo).digest().subarray(0, 2);
  return 'RC-' + agrupar(b32(Buffer.concat([corpo, ck])), 5);
}
function lerRecibo(texto) {
  const t = limpar(texto); if (!t.startsWith('RC')) return null;
  const bin = desb32(t.slice(2)); if (!bin || bin.length < 14) return null;
  const corpo = bin.subarray(0, 12), ck = bin.subarray(12, 14);
  const esperado = crypto.createHash('sha256').update('RC|').update(corpo).digest().subarray(0, 2);
  if (!ck.equals(esperado)) return null;
  return { id: corpo.subarray(0, 8).toString('hex'), ativadaEm: corpo.readUInt32BE(8) * 1000 };
}

module.exports = { MODO, TIPO, gerarChave, gerarRevogacao, verificarChave, calcularExpiracao, somarMeses, descreverPrazo,
  gerarRecibo, lerRecibo, lerMaquinaId, formatarMaquinaId, b32, desb32 };
