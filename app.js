'use strict';
/* Casting Inacapito — app de evaluación offline-first.
 * Datos locales en localStorage; sincronización opcional con Google Apps Script
 * (ver apps-script/Code.gs). Cada cambio queda en una cola ("outbox") y se envía
 * cuando hay conexión. Resolución de conflictos: gana el registro más reciente.
 */

const APP_VERSION = '1.8.0';
const STORE_KEY = 'casting-inacapito:v1';

// levels: guía de qué significa cada nota (1, 3 y 5; 2 y 4 son intermedios).
// Puedes ajustar estos textos a lo que acuerde el jurado.
const CRITERIA = [
  { key: 'entrada', label: 'Entrada triunfal de Inacapito', short: 'Entrada', levels: {
    1: 'Entrada plana: sin idea propia ni energía.',
    3: 'Entrada correcta, con algún detalle original.',
    5: 'Entrada memorable: original, con mucha energía y que capta a todos.' } },
  { key: 'saludo', label: 'Saludo', short: 'Saludo', levels: {
    1: 'Saludo genérico o tímido.',
    3: 'Saludo amable, con algún gesto propio.',
    5: 'Saludo único y expresivo que conecta con el público.' } },
  { key: 'pose', label: 'Pose para fotos', short: 'Pose', levels: {
    1: 'Poses rígidas o siempre iguales.',
    3: 'Poses variadas, pero predecibles.',
    5: 'Poses creativas, variadas y muy fotogénicas.' } },
  { key: 'ambienta', label: 'Cómo se ambienta en distintos contextos', short: 'Ambienta', hint: 'Ferias, colaboraciones, etc.', levels: {
    1: 'No adapta su actuación al contexto.',
    3: 'Se adapta a algunos contextos de forma básica.',
    5: 'Se adapta con naturalidad y creatividad a cada contexto.' } },
  { key: 'carisma', label: 'Carisma', short: 'Carisma', hint: 'En la forma de caminar, expresión y comunicación.', levels: {
    1: 'Poca expresividad al caminar y comunicar.',
    3: 'Expresivo/a a ratos; comunica con cierta soltura.',
    5: 'Gran presencia: camina, se expresa y comunica con mucho carisma.' } },
  { key: 'baile', label: 'Baile', short: 'Baile', levels: {
    1: 'Movimientos escasos o sin ritmo.',
    3: 'Baila con ritmo y algunos pasos propios.',
    5: 'Baile creativo, con ritmo y estilo propio.' } },
];
function levelText(c, v) {
  if (!v) return '';
  if (c.levels[v]) return c.levels[v];
  return v === 2 ? 'Entre 1 y 3: algo más que lo básico, pero aún sin destacar.'
                 : 'Entre 3 y 5: muy bien, pero sin llegar a lo excepcional.';
}
const MAX_SCORE = CRITERIA.length * 5;
const SCALE = [
  { v: 1, t: 'Muy baja' },
  { v: 2, t: 'Baja' },
  { v: 3, t: 'Media' },
  { v: 4, t: 'Alta' },
  { v: 5, t: 'Excelente' },
];
const TIPOS = ['Alumno/a', 'Colaborador/a', 'Docente', 'Exalumno/a', 'Externo/a'];

/* ================= Estado ================= */
function defaultState() {
  return { judge: null, config: { url: '', key: '' }, participants: {}, evaluations: {},
           outbox: [], lastSync: 0, lastError: '', clockOffset: 0, coordKey: '', isCoord: false, closed: false };
}
let S = loadState();
const ui = { formDirty: false, scores: {}, syncing: false, resync: false, checkAdopt: false,
             curHash: '', installPrompt: null, searchText: '' };

function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const s = Object.assign(defaultState(), JSON.parse(raw));
      s.config = Object.assign({ url: '', key: '' }, s.config);
      return s;
    }
  } catch (e) { console.error(e); }
  return defaultState();
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); }
  catch (e) { toast('No se pudo guardar en el teléfono: ' + e.message, 'error'); }
}

/* ================= Utilidades ================= */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const fmt1 = n => (n == null ? '—' : (Math.round(n * 10) / 10).toLocaleString('es-CL', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
const fmtTime = ts => ts ? new Date(ts).toLocaleString('es-CL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
// Hora corregida con el reloj del servidor: evita que un teléfono con la hora mal
// "pierda" sus cambios frente a otros (gana el updatedAt más reciente).
const now = () => Date.now() + (Number(S.clockOffset) || 0);
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function rutClean(r) { return String(r || '').toUpperCase().replace(/[^0-9K]/g, ''); }
function rutValid(r) {
  const c = rutClean(r);
  if (c.length < 2) return false;
  const body = c.slice(0, -1), dv = c.slice(-1);
  if (!/^\d{6,9}$/.test(body)) return false;
  let sum = 0, mul = 2;
  for (let i = body.length - 1; i >= 0; i--) { sum += Number(body[i]) * mul; mul = mul === 7 ? 2 : mul + 1; }
  const res = 11 - (sum % 11);
  return (res === 11 ? '0' : res === 10 ? 'K' : String(res)) === dv;
}
function rutFormat(r) {
  const c = rutClean(r);
  if (c.length < 2) return c;
  return c.slice(0, -1).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + '-' + c.slice(-1);
}

let toastTimer;
function toast(msg, kind = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
}

/* ================= Consultas ================= */
function byNumero(a, b) {
  const na = Number(a.numero) || Infinity, nb = Number(b.numero) || Infinity;
  return na - nb || String(a.nombre).localeCompare(String(b.nombre), 'es');
}
const activeParticipants = () => Object.values(S.participants).filter(p => !p.deleted).sort(byNumero);
// Los marcados "No se presentó" no cuentan como pendientes ni entran al ranking.
const presentParticipants = () => activeParticipants().filter(p => !p.ausente);
const activeEvals = () => Object.values(S.evaluations).filter(e => {
  const p = S.participants[e.participantId];
  return !e.deleted && p && !p.deleted && !p.ausente;
});
const evalId = pid => S.judge.id + '|' + pid;
function myEval(pid) { const e = S.evaluations[evalId(pid)]; return e && !e.deleted ? e : null; }
function totalOf(scores) { return CRITERIA.reduce((s, c) => s + (Number(scores?.[c.key]) || 0), 0); }

function computeResults() {
  const byP = {};
  activeEvals().forEach(e => (byP[e.participantId] = byP[e.participantId] || []).push(e));
  const rows = presentParticipants().map(p => {
    const es = (byP[p.id] || []).sort((a, b) => String(a.judgeName).localeCompare(String(b.judgeName), 'es'));
    const n = es.length;
    const avg = n ? es.reduce((s, e) => s + totalOf(e.scores), 0) / n : null;
    const crit = {};
    CRITERIA.forEach(c => { crit[c.key] = n ? es.reduce((s, e) => s + (Number(e.scores?.[c.key]) || 0), 0) / n : null; });
    return { p, evals: es, n, avg, crit };
  });
  rows.sort((a, b) => (b.avg ?? -1) - (a.avg ?? -1) || b.n - a.n || String(a.p.nombre).localeCompare(String(b.p.nombre), 'es'));
  let place = 0, prev = null;
  rows.forEach((r, i) => {
    if (r.avg == null) { r.place = null; return; }
    if (prev == null || Math.abs(r.avg - prev) > 1e-9) place = i + 1;
    r.place = place; prev = r.avg;
  });
  return rows;
}

function judgesSummary() {
  const m = {};
  activeEvals().forEach(e => {
    const j = m[e.judgeId] = m[e.judgeId] || { id: e.judgeId, name: e.judgeName, count: 0, last: 0 };
    j.count++;
    if (e.updatedAt > j.last) { j.last = e.updatedAt; j.name = e.judgeName; }
  });
  return Object.values(m).sort((a, b) => String(a.name).localeCompare(String(b.name), 'es'));
}

/* ================= Mutaciones ================= */
function markDirty(key) { if (!S.outbox.includes(key)) S.outbox.push(key); }

function putParticipant(p) {
  p.updatedAt = now();
  S.participants[p.id] = p;
  markDirty('p:' + p.id);
  save(); scheduleSync();
}
function putEvaluation(e) {
  e.updatedAt = now();
  S.evaluations[e.id] = e;
  markDirty('e:' + e.id);
  save(); scheduleSync();
}

/* ================= Sincronización ================= */
let syncTimer;
function scheduleSync(delay = 800) { clearTimeout(syncTimer); syncTimer = setTimeout(() => sync(false), delay); }
const isConfigured = () => !!(S.config.url && S.config.key);

function outboxItem(key) {
  return key.startsWith('p:') ? S.participants[key.slice(2)] : S.evaluations[key.slice(2)];
}

/** Sincroniza con el servidor. `extra` agrega campos a la solicitud (ej. acción de coordinación).
 *  Devuelve true si la sincronización resultó. */
async function sync(manual, extra) {
  if (!S.judge) return false;
  if (!isConfigured()) {
    if (manual) { toast('Ingresa el código del evento en Ajustes'); location.hash = '#/ajustes'; }
    updateChip(); return false;
  }
  if (!navigator.onLine) {
    if (manual) toast('Sin conexión. Los datos quedan guardados y se enviarán después.');
    updateChip(); return false;
  }
  if (ui.syncing) { if (extra) toast('Espera un momento, se está sincronizando…'); ui.resync = true; return false; }
  ui.syncing = true; updateChip();

  let changed = 0, okSync = false;
  const outboxBefore = S.outbox.length;
  const firstSync = !S.lastSync;  // para quitar el "Cargando participantes…" aunque no llegue nada
  const t0 = Date.now();
  const snapshot = new Map(S.outbox.map(k => [k, outboxItem(k)?.updatedAt]));
  const participants = S.outbox.filter(k => k.startsWith('p:')).map(outboxItem).filter(Boolean);
  const evaluations = S.outbox.filter(k => k.startsWith('e:')).map(outboxItem).filter(Boolean);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(S.config.url, {
      method: 'POST',
      // text/plain evita el "preflight" CORS que Apps Script no soporta
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({ action: 'sync', key: S.config.key, coordKey: S.coordKey || '', judge: S.judge,
        participants, evaluations, version: APP_VERSION }, extra || {})),
      redirect: 'follow',
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); }
    catch { throw new Error('Respuesta inesperada del servidor. ¿La URL es la de la implementación (termina en /exec)?'); }
    if (!data.ok) throw new Error(data.error || 'Error del servidor');

    const t1 = Date.now();
    if (Number(data.serverTime)) S.clockOffset = Math.round(Number(data.serverTime) - (t0 + t1) / 2);
    changed = mergeRemote(data.participants || [], data.evaluations || [], false);
    // Quitamos de la cola solo lo que no cambió mientras se enviaba
    S.outbox = S.outbox.filter(k => !(snapshot.has(k) && outboxItem(k)?.updatedAt === snapshot.get(k)));

    // Versión del script del servidor (los antiguos no la informan = 1)
    S.apiVersion = Number(data.apiVersion) || 1;
    // Estado del evento y permisos (servidores antiguos no los informan)
    if ('closed' in data) {
      if (!!data.closed !== !!S.closed) changed++;
      S.closed = !!data.closed;
    }
    if ('isCoord' in data) {
      if (S.coordKey && !data.isCoord) { S.coordKey = ''; toast('El PIN de coordinación no es correcto', 'error'); changed++; }
      if (!!data.isCoord !== !!S.isCoord) changed++;
      S.isCoord = !!data.isCoord;
    }
    // Cambios rechazados por el servidor: se vuelve a la versión del servidor
    const rej = data.rejected || [];
    if (rej.length) {
      const srvP = new Map((data.participants || []).map(x => [String(x.id), x]));
      const srvE = new Map((data.evaluations || []).map(x => [String(x.id), x]));
      rej.forEach(r => {
        const id = String(r.id);
        if (r.type === 'p') { if (srvP.has(id)) S.participants[id] = normalizeParticipant(srvP.get(id)); else delete S.participants[id]; }
        else { if (srvE.has(id)) S.evaluations[id] = normalizeEvaluation(srvE.get(id)); else delete S.evaluations[id]; }
        S.outbox = S.outbox.filter(k => k !== r.type + ':' + id);
      });
      changed++;
      const why = rej.some(r => r.reason === 'closed') ? 'la evaluación está cerrada' : 'solo coordinación puede modificar participantes';
      toast(`${rej.length} cambio(s) no se aplicaron: ${why}.`, 'error');
    }

    S.lastSync = Date.now();
    S.lastError = '';
    okSync = true;
    if (manual && !rej.length) toast('Sincronizado ✓', 'ok');
    if (ui.checkAdopt) { ui.checkAdopt = false; if (offerAdoptSameName()) changed++; }
  } catch (e) {
    S.lastError = e.name === 'AbortError' ? 'Tiempo de espera agotado' : (e.message || String(e));
    if (manual) toast('No se pudo sincronizar: ' + S.lastError, 'error');
  } finally {
    clearTimeout(timer);
    ui.syncing = false;
    save();
    updateChip();
    // Redibuja solo si algo cambió y nadie está escribiendo (si no, se cierra el teclado
    // o se pierde lo tecleado en el buscador cada 30 s).
    const { view } = route();
    const typing = document.activeElement && document.activeElement.matches('#view input, #view textarea, #view select');
    if ((changed || firstSync || S.outbox.length !== outboxBefore) && !ui.formDirty && !typing &&
        ['participantes', 'mis', 'resultados', 'detalle', 'ajustes'].includes(view)) render(true);
    if (ui.resync) { ui.resync = false; scheduleSync(300); }
  }
  return okSync;
}

/* ===== Roles y estado del evento ===== */
// Sin servidor (modo local) no hay a quién preguntar: el teléfono puede hacer todo.
const canManage = () => !isConfigured() || !!S.isCoord;
const isClosed = () => isConfigured() && !!S.closed;

/* ===== Identidad del jurado (evita duplicados al reinstalar o cambiar de navegador) ===== */
function adoptJudge(target) {
  const oldId = S.judge.id;
  if (oldId === target.id) return;
  Object.values(S.evaluations).filter(e => e.judgeId === oldId && !e.deleted).forEach(e => {
    const nid = target.id + '|' + e.participantId;
    const t = S.evaluations[nid];
    if (!t || t.deleted || Number(t.updatedAt) < Number(e.updatedAt)) {
      S.evaluations[nid] = Object.assign({}, e, { id: nid, judgeId: target.id, judgeName: S.judge.name, updatedAt: now() });
      markDirty('e:' + nid);
    }
    S.evaluations[e.id] = Object.assign({}, e, { deleted: true, updatedAt: now() });
    markDirty('e:' + e.id);
  });
  S.judge = { id: target.id, name: S.judge.name };
  save(); scheduleSync();
}
function offerAdoptSameName() {
  const me = norm(S.judge.name).trim();
  const m = judgesSummary().find(j => j.id !== S.judge.id && norm(j.name).trim() === me);
  if (!m) return false;
  if (!confirm(`Ya hay un jurado llamado "${m.name}" con ${m.count} evaluación(es) en la planilla.\n\n` +
    '¿Eres tú (por ejemplo, desde otro navegador o tras reinstalar la app)? Si aceptas, seguirás con esas mismas evaluaciones y no aparecerás duplicado.')) return false;
  adoptJudge(m);
  toast('Listo: recuperaste tus evaluaciones', 'ok');
  return true;
}

/** Fusiona registros externos: gana el más reciente. markNew=true los agrega a la cola. */
function mergeRemote(participants, evaluations, markNew) {
  let changed = 0;
  participants.forEach(p => {
    if (!p || !p.id) return;
    const local = S.participants[p.id];
    if (!local || Number(p.updatedAt) > Number(local.updatedAt || 0)) {
      S.participants[p.id] = normalizeParticipant(p); changed++;
      if (markNew) markDirty('p:' + p.id);
    }
  });
  evaluations.forEach(e => {
    if (!e || !e.id) return;
    const local = S.evaluations[e.id];
    if (!local || Number(e.updatedAt) > Number(local.updatedAt || 0)) {
      S.evaluations[e.id] = normalizeEvaluation(e); changed++;
      if (markNew) markDirty('e:' + e.id);
    }
  });
  return changed;
}
function normalizeParticipant(p) {
  return { id: String(p.id), numero: p.numero == null ? '' : String(p.numero), nombre: String(p.nombre || ''),
    rut: String(p.rut || ''), email: String(p.email || ''), telefono: String(p.telefono || ''),
    tipo: String(p.tipo || ''), carrera: String(p.carrera || ''), sede: String(p.sede || ''),
    createdBy: String(p.createdBy || ''), createdAt: Number(p.createdAt) || 0,
    updatedAt: Number(p.updatedAt) || 0, deleted: p.deleted === true || p.deleted === 'true',
    ausente: p.ausente === true || p.ausente === 'true' };
}
function normalizeEvaluation(e) {
  const scores = {};
  CRITERIA.forEach(c => { const v = Number(e.scores?.[c.key]); scores[c.key] = v >= 1 && v <= 5 ? v : 0; });
  return { id: String(e.id), participantId: String(e.participantId), judgeId: String(e.judgeId),
    judgeName: String(e.judgeName || ''), scores, total: totalOf(scores), comentario: String(e.comentario || ''),
    updatedAt: Number(e.updatedAt) || 0, deleted: e.deleted === true || e.deleted === 'true' };
}

function updateChip() {
  const chip = $('#sync-chip');
  if (!chip) return;
  const pend = S.outbox.length;
  let text, cls;
  if (!isConfigured()) { text = 'Modo local'; cls = ''; }
  else if (ui.syncing) { text = 'Sincronizando…'; cls = 'busy'; }
  else if (!navigator.onLine) { text = pend ? `Sin conexión · ${pend}` : 'Sin conexión'; cls = 'warn'; }
  else if (S.lastError) { text = pend ? `Error · ${pend} pend.` : 'Error de sync'; cls = 'err'; }
  else if (pend) { text = `${pend} pendiente${pend > 1 ? 's' : ''}`; cls = 'warn'; }
  else { text = '✓ ' + (S.lastSync ? new Date(S.lastSync).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' }) : 'Al día'); cls = 'ok'; }
  chip.textContent = text;
  chip.className = 'chip ' + cls;
  chip.title = S.lastError ? 'Último error: ' + S.lastError : 'Sincronizar ahora';
}

/* ================= Configuración compartible ================= */
// Servidor del casting (Apps Script). La URL sola no permite leer ni escribir nada:
// además se necesita el código del evento, que NO está en el código fuente.
// Así el enlace para jurados es corto y legible (…/#k=codigo) en vez de un texto
// codificado largo, que los filtros anti-phishing y lectores de QR marcan como sospechoso.
const DEFAULT_SERVER = 'https://script.google.com/macros/s/AKfycby6Uhcj3L1fCzS1KRen87Aztj6KAa3lA8vAKOnQ5zFrB4VkUcvlWf0S7uhLMWo2PUcr/exec';

// Dirección oficial de la app. La copia antigua en github.io queda solo para avisar el cambio:
// Google marcó ese dominio completo (vicentemitrescheffer-maker.github.io) como sospechoso.
const APP_HOME = 'https://casting-inacapito.vercel.app/';
const isOldHost = () => /\.github\.io$/i.test(location.hostname);
function movedBanner() {
  if (!isOldHost()) return '';
  const link = APP_HOME + (S.config.key && S.config.url === DEFAULT_SERVER ? '#k=' + encodeURIComponent(S.config.key) : '');
  return `<div class="notice err" style="margin-top:12px"><b>📢 La app se cambió de dirección.</b>
    Ábrela en la nueva y, si la tenías instalada, instálala de nuevo desde ahí (tus evaluaciones ya enviadas no se pierden).
    <div class="btn-row"><a class="btn primary block" href="${esc(link)}">Abrir la nueva app</a></div></div>`;
}

function configLink() {
  const base = isOldHost() ? APP_HOME : location.origin + location.pathname;
  if (S.config.url === DEFAULT_SERVER) return base + '#k=' + encodeURIComponent(S.config.key);
  const payload = btoa(unescape(encodeURIComponent(JSON.stringify({ u: S.config.url, k: S.config.key }))));
  return base + '#cfg=' + encodeURIComponent(payload);
}
/** Acepta: enlace con #cfg=… (formato antiguo), enlace con #k=código, o el código solo. */
function parseConfigText(text) {
  const t = String(text || '').trim();
  const m = t.match(/cfg=([^&\s]+)/);
  if (m) {
    try {
      const o = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(m[1])))));
      if (o && o.u && o.k) return { url: String(o.u).trim(), key: String(o.k).trim() };
    } catch (e) { /* inválido */ }
    return null;
  }
  const k = t.match(/[#&?]k=([^&\s]+)/);
  if (k) return { url: DEFAULT_SERVER, key: decodeURIComponent(k[1]).trim() };
  // Código escrito a mano: los teléfonos suelen poner mayúscula inicial (t ya viene sin espacios al borde)
  const code = t.toLowerCase();
  if (/^[\w.-]{4,64}$/.test(code)) return { url: DEFAULT_SERVER, key: code };
  return null;
}
function applyConfig(cfg) {
  S.config = { url: cfg.url, key: cfg.key };
  S.lastError = '';
  ui.checkAdopt = true;
  save(); updateChip();
}

/* ================= Router ================= */
function route() {
  const h = location.hash.replace(/^#\/?/, '');
  const [view, ...args] = h.split('/');
  return { view: view || 'participantes', args: args.map(decodeURIComponent) };
}
function go(path) { location.hash = '#/' + path; }

function render(keepScroll) {
  const main = $('#view');
  const y = window.scrollY;
  ui.formDirty = false;
  ui.curHash = location.hash;
  document.body.classList.toggle('setup', !S.judge);
  $('#judge-label').textContent = S.judge ? 'Jurado: ' + S.judge.name : 'Evaluación de participantes';
  updateChip();

  if (!S.judge) { main.innerHTML = movedBanner() + viewSetup(); bindSetup(); return; }

  const { view, args } = route();
  $$('#tabbar a').forEach(a => a.classList.toggle('active', a.dataset.tab === (
    { evaluar: 'participantes', nuevo: 'participantes', editar: 'participantes', detalle: 'resultados' }[view] || view)));

  const views = {
    participantes: [viewParticipants, bindParticipants],
    nuevo: [() => viewParticipantForm(null), () => bindParticipantForm(null)],
    editar: [() => viewParticipantForm(args[0]), () => bindParticipantForm(args[0])],
    evaluar: [() => viewEvaluate(args[0]), () => bindEvaluate(args[0])],
    mis: [viewMine, null],
    resultados: [viewResults, bindResults],
    detalle: [() => viewDetail(args[0]), null],
    ajustes: [viewSettings, bindSettings],
  };
  const [v, b] = views[view] || views.participantes;
  main.innerHTML = movedBanner() + v();
  if (b) b();
  if (keepScroll) window.scrollTo(0, y); else window.scrollTo(0, 0);
}

/* ================= Vista: primer ingreso ================= */
function viewSetup() {
  const iosBrowser = isIOS() && !isStandalone();
  return `
    ${iosBrowser ? `<div class="notice warn" style="margin-top:16px">
      <b>📲 iPhone: instala la app antes de empezar.</b><br>
      Toca <b>Compartir</b> ⬆️ (abajo) → <b>“Agregar a inicio”</b>, y luego ábrela desde el ícono <b>Casting</b>.
      Así tus evaluaciones quedan guardadas en la app.</div>` : ''}
    <div class="card" style="margin-top:${iosBrowser ? 10 : 20}px">
      <h1>¡Bienvenido/a, jurado!</h1>
      <p class="muted">Aquí evaluarás a los participantes del casting del corpóreo <b>Inacapito</b>. Funciona incluso sin internet.</p>
      <form id="setup-form" novalidate>
        <label class="field"><span>1. Tu nombre <em>*</em></span>
          <input name="name" autocomplete="name" required placeholder="Ej: María González">
          <small class="muted small">Así aparecerás en los resultados.</small></label>
        <label class="field"><span>2. Código del evento</span>
          <input name="cfg" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Te lo da el coordinador">
          <small class="muted small" id="cfg-help">Conecta tu teléfono con el de los demás jurados.</small></label>
        <button class="btn primary block" type="submit">Comenzar</button>
      </form>
    </div>`;
}
function bindSetup() {
  const f = $('#setup-form');
  if (isConfigured()) {
    f.cfg.value = S.config.url === DEFAULT_SERVER ? S.config.key : '(código recibido ✓)';
    $('#cfg-help').textContent = '✓ Código recibido desde el enlace.';
  }
  f.addEventListener('submit', ev => {
    ev.preventDefault();
    const name = f.name.value.trim();
    if (!name) { toast('Escribe tu nombre'); f.name.focus(); return; }
    const cfgTxt = f.cfg.value.trim();
    if (!cfgTxt && !confirm('No ingresaste el código del evento.\n\nSin él, tus evaluaciones quedan solo en este teléfono y no se juntan con las de los demás jurados. Puedes agregarlo después en Ajustes.\n\n¿Continuar sin código?')) { f.cfg.focus(); return; }
    if (cfgTxt && !cfgTxt.startsWith('(')) {
      const cfg = parseConfigText(cfgTxt);
      if (!cfg) { toast('El código no es válido. Revísalo con el coordinador.', 'error'); f.cfg.focus(); return; }
      applyConfig(cfg);
    }
    S.judge = { id: 'j_' + uid().slice(0, 8), name };
    ui.checkAdopt = true;
    save();
    go('participantes');
    render();
    sync(isConfigured());  // si hay código, avisa si es incorrecto
  });
}

/* ================= Vista: participantes ================= */
/** Aviso destacado cuando la sincronización no está funcionando (código malo o sin código). */
function statusBanner() {
  if (isClosed()) return `<div class="notice closed"><b>🔒 La evaluación está cerrada.</b> Ya no se pueden modificar notas. Los resultados finales están en <a href="#/resultados">Resultados ›</a></div>`;
  if (!isConfigured()) return `<div class="notice warn"><b>Modo local:</b> tus notas quedan solo en este teléfono y no se juntan con las de los demás jurados.
    <a href="#/ajustes">Ingresar código del evento ›</a></div>`;
  if (/código/i.test(S.lastError)) return `<div class="notice err"><b>El código del evento es incorrecto.</b> Tus notas están guardadas en el teléfono, pero no se están enviando.
    <a href="#/ajustes">Corregir código ›</a></div>`;
  return '';
}
function nextPending(afterPid) {
  const ps = presentParticipants();
  const pending = ps.filter(x => !myEval(x.id));
  // Posición según el N° (sirve aunque afterPid sea un ausente, que no está en la lista)
  const ref = afterPid && S.participants[afterPid];
  return (ref ? pending.find(x => byNumero(x, ref) > 0) : null) || pending[0] || null;
}
function viewParticipants() {
  const ps = activeParticipants();
  const pres = ps.filter(p => !p.ausente);
  const absent = ps.length - pres.length;
  const done = pres.filter(p => myEval(p.id)).length;
  const evalCounts = {};
  activeEvals().forEach(e => { evalCounts[e.participantId] = (evalCounts[e.participantId] || 0) + 1; });
  const next = nextPending();
  const filter = ui.filter || 'todos';

  const items = ps.map(p => {
    const me = myEval(p.id);
    const n = evalCounts[p.id] || 0;
    const sub = [rutFormat(p.rut), p.tipo].filter(Boolean).join(' · ');
    const hay = norm([p.nombre, p.rut, rutClean(p.rut), p.numero].join(' '));
    if (p.ausente) return `<li data-s="${esc(hay)}" data-st="ausentes" class="absent"><a class="row" href="#/evaluar/${encodeURIComponent(p.id)}">
      <span class="num">${esc(p.numero || '–')}</span>
      <div class="grow"><strong>${esc(p.nombre)}</strong><small>${esc(sub)}</small></div>
      <span class="badge absent">No se presentó</span>
    </a></li>`;
    return `<li data-s="${esc(hay)}" data-st="${me ? 'evaluados' : 'pendientes'}"><a class="row" href="#/evaluar/${encodeURIComponent(p.id)}">
      <span class="num">${esc(p.numero || '–')}</span>
      <div class="grow"><strong>${esc(p.nombre)}</strong><small>${esc(sub)}${n ? ` · ${n} jurado${n > 1 ? 's' : ''}` : ''}</small></div>
      ${me ? `<span class="badge ok">✓ ${me.total}/${MAX_SCORE}</span>` : '<span class="badge pend">Evaluar ›</span>'}
    </a></li>`;
  }).join('');

  const chip = (k, label, n) => `<button type="button" class="fchip ${filter === k ? 'on' : ''}" data-f="${k}">${label} <b>${n}</b></button>`;
  const pct = pres.length ? Math.round(done / pres.length * 100) : 0;

  return `
    ${statusBanner()}
    ${!S.seenHelp ? `<div class="card help">
      <h3>¿Cómo evaluar?</h3>
      <ol>
        <li>Toca <b>Evaluar siguiente</b> o un participante con <span class="badge pend">Evaluar ›</span>.</li>
        <li>Marca de <b>1 a 5</b> cada uno de los 6 criterios. La pantalla avanza sola.</li>
        <li>Toca <b>Guardar evaluación</b>: verás una confirmación y podrás pasar al siguiente.</li>
      </ol>
      <p class="small muted">Todo queda guardado aunque no haya internet, y se envía solo cuando vuelve la conexión. Puedes corregir una nota cuando quieras.</p>
      <button class="btn block" type="button" id="helpok">Entendido</button>
    </div>` : ''}
    ${ps.length ? `<div class="progress-card card">
      <div class="progress-top"><span><b>${done}</b> de <b>${pres.length}</b> evaluados por ti</span><span class="muted">${pct}%</span></div>
      <div class="bar big"><i style="width:${pct}%"></i></div>
      ${isClosed() ? '' : next ? `<a class="btn primary block" style="margin-top:12px" href="#/evaluar/${encodeURIComponent(next.id)}">▶ Evaluar siguiente: N° ${esc(next.numero || '–')} · ${esc(next.nombre)}</a>`
        : pres.length ? '<p class="center" style="margin:10px 0 0"><b>🎉 ¡Evaluaste a todos los participantes!</b></p>' : ''}
      ${absent ? `<p class="small muted" style="margin:8px 0 0">🚫 ${absent === 1 ? '1 participante no se presentó y no cuenta como pendiente.'
        : `${absent} participantes no se presentaron y no cuentan como pendientes.`}</p>` : ''}
    </div>` : ''}
    <div class="toolbar">
      <input type="search" id="q" placeholder="Buscar nombre, RUT o N°" value="${esc(ui.searchText)}" autocomplete="off">
      ${canManage() ? '<a class="btn" href="#/nuevo">+ Agregar</a>' : ''}
    </div>
    ${ps.length ? `<div class="fchips">${chip('todos', 'Todos', ps.length)}${chip('pendientes', 'Por evaluar', pres.length - done)}${chip('evaluados', 'Evaluados', done)}${absent ? chip('ausentes', 'No vinieron', absent) : ''}</div>
      <ul class="list" id="plist">${items}</ul><p class="empty hidden" id="nores">No hay participantes en esta lista.</p>`
      : isConfigured() && !S.lastSync && !S.lastError && navigator.onLine
        ? `<div class="empty loading"><span class="spinner" aria-hidden="true"></span><b>Cargando participantes…</b>Conectando con la planilla del casting. La primera vez puede tardar unos segundos.</div>`
      : `<div class="empty"><b>Aún no hay participantes</b>${canManage()
          ? 'Toca “+ Agregar” para registrar al primero.'
          : 'La coordinación los está registrando. Aparecerán aquí automáticamente.'}</div>`}`;
}
function bindParticipants() {
  const q = $('#q');
  $('#helpok')?.addEventListener('click', () => { S.seenHelp = true; save(); $('.help')?.remove(); });
  $$('.fchip').forEach(b => b.addEventListener('click', () => {
    ui.filter = b.dataset.f;
    $$('.fchip').forEach(x => x.classList.toggle('on', x === b));
    apply();
  }));
  const apply = () => {
    ui.searchText = q.value;
    const t = norm(q.value.trim()).replace(/[.\-]/g, '');
    const f = ui.filter || 'todos';
    let shown = 0;
    $$('#plist li').forEach(li => {
      const ok = (!t || li.dataset.s.replace(/[.\-]/g, '').includes(t)) && (f === 'todos' || li.dataset.st === f);
      li.classList.toggle('hidden', !ok); if (ok) shown++;
    });
    $('#nores')?.classList.toggle('hidden', shown > 0);
  };
  q.addEventListener('input', apply);
  apply();
}

/* ================= Vista: formulario participante ================= */
// Teléfono: el prefijo +56 9 es fijo; se ingresan solo los 8 dígitos restantes.
function phoneLocal(t) { const d = String(t || '').replace(/\D/g, ''); return d.length > 8 ? d.slice(-8) : d; }
function phoneLocalFmt(t) { const d = phoneLocal(t); return d.length > 4 ? d.slice(0, 4) + ' ' + d.slice(4) : d; }
function phoneFull(t) { const d = phoneLocal(t); return d ? '+56 9 ' + phoneLocalFmt(d) : ''; }
function nextNumero() {
  const nums = Object.values(S.participants).filter(p => !p.deleted).map(p => Number(p.numero) || 0);
  return String((nums.length ? Math.max(...nums) : 0) + 1);
}
function viewParticipantForm(pid) {
  if (!canManage()) return `<div class="card lock center"><div style="font-size:34px">🔒</div>
    <h3>Solo la coordinación registra participantes</h3>
    <p class="small muted">Si falta alguien o hay un dato malo, avísale a quien coordina.</p>
    <a class="btn block" href="#/participantes">Volver a la lista</a></div>`;
  const p = pid ? S.participants[pid] : null;
  if (pid && !p) return `<div class="empty"><b>Participante no encontrado</b><a href="#/participantes">Volver</a></div>`;
  const v = p || { numero: nextNumero(), tipo: TIPOS[0] };
  return `
    <h1>${p ? 'Editar participante' : 'Nuevo participante'}</h1>
    <form id="pform" class="card" novalidate>
      <div class="grid2">
        <label class="field"><span>N° de participante</span>
          <input name="numero" inputmode="numeric" value="${esc(v.numero)}"></label>
        <label class="field"><span>RUT <em>*</em></span>
          <input name="rut" required placeholder="12.345.678-9" value="${esc(rutFormat(v.rut || ''))}" ${p ? 'readonly' : ''} autocomplete="off">
          ${p ? '<small class="muted small">El RUT no se puede cambiar.</small>' : ''}</label>
      </div>
      <label class="field"><span>Nombre completo <em>*</em></span>
        <input name="nombre" required autocomplete="off" value="${esc(v.nombre)}"></label>
      <div class="grid2">
        <label class="field"><span>Email</span>
          <input name="email" type="email" inputmode="email" autocomplete="off" value="${esc(v.email)}"></label>
        <label class="field"><span>Teléfono</span>
          <div class="phone"><span>+56 9</span>
            <input name="telefono" type="tel" inputmode="numeric" placeholder="1234 5678" autocomplete="off" value="${esc(phoneLocalFmt(v.telefono))}"></div></label>
      </div>
      <label class="field"><span>Tipo</span>
        <select name="tipo">${TIPOS.map(t => `<option ${t === v.tipo ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>
      <div class="btn-row">
        <a class="btn" href="${p ? '#/evaluar/' + encodeURIComponent(p.id) : '#/participantes'}">Cancelar</a>
        ${p ? '<button class="btn primary" type="submit">Guardar cambios</button>'
            : '<button class="btn" type="submit" data-after="lista">Guardar</button>'}
      </div>
      ${p ? '' : '<button class="btn primary block" type="submit" data-after="otro" style="margin-top:8px">Guardar y agregar otro</button>'}
      ${p ? '<div class="btn-row"><button class="btn danger" type="button" id="pdel">Eliminar participante</button></div>' : ''}
    </form>`;
}
function bindParticipantForm(pid) {
  if (!canManage()) return;
  const f = $('#pform');
  if (!f) return;
  f.addEventListener('input', ev => {
    ui.formDirty = true;
    const field = ev.target.closest('.field');
    if (field && field.classList.contains('invalid')) { field.classList.remove('invalid'); field.querySelector('.err')?.remove(); }
  });
  f.rut.addEventListener('blur', () => { if (!pid && f.rut.value.trim()) f.rut.value = rutFormat(f.rut.value); });
  f.telefono.addEventListener('blur', () => { f.telefono.value = phoneLocalFmt(f.telefono.value); });

  const setErr = (input, msg) => {
    const field = input.closest('.field');
    field.classList.toggle('invalid', !!msg);
    field.querySelector('.err')?.remove();
    if (msg) field.insertAdjacentHTML('beforeend', `<small class="err">${esc(msg)}</small>`);
  };

  f.addEventListener('submit', ev => {
    ev.preventDefault();
    const val = n => f[n].value.trim();
    let ok = true;
    if (!val('nombre')) { setErr(f.nombre, 'Ingresa el nombre'); ok = false; } else setErr(f.nombre, '');
    if (!pid) {
      if (!rutValid(val('rut'))) { setErr(f.rut, 'RUT inválido (revisa el dígito verificador)'); ok = false; } else setErr(f.rut, '');
    }
    if (val('email') && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val('email'))) { setErr(f.email, 'Email inválido'); ok = false; } else setErr(f.email, '');
    if (val('telefono') && phoneLocal(val('telefono')).length !== 8) { setErr(f.telefono, 'Ingresa los 8 dígitos después del +56 9'); ok = false; } else setErr(f.telefono, '');
    if (!ok) { $('.field.invalid input')?.focus(); return; }

    const id = pid || 'p_' + rutClean(val('rut'));
    const existing = S.participants[id];
    if (!pid && existing && !existing.deleted) {
      setErr(f.rut, `Este RUT ya está registrado (N° ${existing.numero || '–'}: ${existing.nombre})`);
      f.rut.focus();
      return;
    }
    const base = existing || { id, createdBy: S.judge.name, createdAt: now() };
    putParticipant(Object.assign({}, base, {
      numero: val('numero'), nombre: val('nombre'), rut: pid ? existing.rut : rutFormat(val('rut')),
      email: val('email'), telefono: phoneFull(val('telefono')), tipo: f.tipo.value, deleted: false,
    }));
    ui.formDirty = false;
    if (pid) { toast('Datos actualizados', 'ok'); go('evaluar/' + encodeURIComponent(id)); return; }
    const nombre = val('nombre');
    if (ev.submitter && ev.submitter.dataset.after === 'otro') {
      render();  // formulario en blanco con el N° siguiente
      toast(`✓ ${nombre} registrado/a. Ingresa el siguiente.`, 'ok');
      $('#pform input[name=rut]')?.focus();
    } else {
      toast(`✓ ${nombre} registrado/a`, 'ok');
      go('participantes');
    }
  });

  $('#pdel')?.addEventListener('click', () => {
    const p = S.participants[pid];
    if (!confirm(`¿Eliminar a ${p.nombre}? Sus evaluaciones dejarán de contar en los resultados (para todos los jurados).`)) return;
    putParticipant(Object.assign({}, p, { deleted: true }));
    ui.formDirty = false;
    toast('Participante eliminado');
    go('participantes');
  });
}

/* ================= Vista: evaluar ================= */
function viewEvaluate(pid) {
  const p = S.participants[pid];
  if (!p || p.deleted) return `<div class="empty"><b>Participante no encontrado</b><a href="#/participantes">Volver a la lista</a></div>`;
  const me = myEval(pid);
  ui.scores = Object.assign({}, me ? me.scores : {});
  const others = activeEvals().filter(e => e.participantId === pid && e.judgeId !== S.judge.id).length;
  const ps = activeParticipants();
  const pos = ps.findIndex(x => x.id === pid);
  const prev = ps[pos - 1], nextP = ps[pos + 1];
  const left = presentParticipants().filter(x => !myEval(x.id) && x.id !== pid).length;

  const navBtn = (x, label) => x
    ? `<a class="btn sm" href="#/evaluar/${encodeURIComponent(x.id)}">${label}</a>`
    : `<span class="btn sm" aria-disabled="true" style="visibility:hidden">${label}</span>`;
  const evalnav = `<div class="evalnav">
      ${navBtn(prev, '‹ Anterior')}
      <span class="small muted center">Participante <b>${pos + 1}</b> de <b>${ps.length}</b><br>${left ? `Te faltan ${left} más` : p.ausente ? 'No te falta nadie' : 'Es el último que te falta'}</span>
      ${navBtn(nextP, 'Siguiente ›')}
    </div>`;
  // Botón de coordinación para marcar/desmarcar "No se presentó"
  const absentBtn = canManage() && !isClosed()
    ? `<button class="btn ${p.ausente ? 'primary' : ''} block" type="button" id="absentToggle" style="margin-top:12px">${p.ausente ? '✓ Llegó: marcar como presente' : '🚫 No se presentó'}</button>` : '';

  if (p.ausente) return `
    ${statusBanner()}
    ${evalnav}
    <div class="card person">
      <div style="display:flex;gap:12px;align-items:center">
        <span class="num">${esc(p.numero || '–')}</span>
        <div class="grow"><h1>${esc(p.nombre)}</h1><div class="meta">${esc([rutFormat(p.rut), p.tipo].filter(Boolean).join(' · '))}</div></div>
      </div>
    </div>
    <div class="card absent-card center">
      <div style="font-size:34px">🚫</div>
      <h3>No se presentó</h3>
      <p class="small muted">No cuenta como pendiente para ningún jurado ni aparece en el ranking.${canManage() ? ' Si llega más tarde, márcalo como presente para poder evaluarlo.' : ' Si llega más tarde, pide a coordinación que lo marque como presente.'}</p>
      ${absentBtn}
      ${nextPending(pid) ? `<a class="btn ${canManage() ? '' : 'primary'} block" style="margin-top:10px" href="#/evaluar/${encodeURIComponent(nextPending(pid).id)}">Evaluar siguiente: ${esc(nextPending(pid).nombre)} ›</a>` : ''}
    </div>`;

  const closed = isClosed();
  const crits = CRITERIA.map((c, i) => `
    <section class="card crit" data-crit="${c.key}">
      <h3><span class="idx">${i + 1}.</span> ${esc(c.label)}</h3>
      <p>${c.hint ? esc(c.hint) + ' · ' : ''}Creatividad de 1 a 5</p>
      <div class="scale" role="radiogroup" aria-label="${esc(c.label)}">
        ${SCALE.map(s => `<button type="button" role="radio" data-v="${s.v}" aria-checked="${ui.scores[c.key] === s.v}" ${closed ? 'disabled' : ''}
          class="${ui.scores[c.key] === s.v ? 'on' : ''}"><b>${s.v}</b><small>${s.t}</small></button>`).join('')}
      </div>
      <p class="lvl" data-lvl>${esc(levelText(c, ui.scores[c.key]))}</p>
      <details class="guide"><summary>¿Qué significa cada nota?</summary>
        <ul>${[1, 3, 5].map(v => `<li><b>${v}</b> ${esc(c.levels[v])}</li>`).join('')}<li class="muted">2 y 4 son puntos intermedios.</li></ul>
      </details>
    </section>`).join('');

  return `
    ${statusBanner()}
    ${evalnav}
    <div class="card person">
      <div style="display:flex;gap:12px;align-items:center">
        <span class="num">${esc(p.numero || '–')}</span>
        <div class="grow">
          <h1>${esc(p.nombre)}</h1>
          <div class="meta">${esc([rutFormat(p.rut), p.tipo].filter(Boolean).join(' · '))}</div>
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:8px">
        <span class="small muted">${me ? 'Tu evaluación: ' + fmtTime(me.updatedAt) : 'Aún no lo evalúas'}${others ? ` · ${others} jurado${others > 1 ? 's' : ''} más` : ''}</span>
        ${canManage() ? `<a class="linkbtn small" href="#/editar/${encodeURIComponent(p.id)}">Editar datos</a>` : ''}
      </div>
      ${me ? '' : absentBtn}
    </div>
    <p class="legend">Escala de creatividad: 1 = muy baja · 3 = media · 5 = excelente</p>
    ${crits}
    <section class="card">
      <label class="field" style="margin:0"><span>Observaciones (opcional)</span>
        <textarea id="comentario" ${closed ? 'readonly' : ''} placeholder="Fortalezas, aspectos a mejorar, disponibilidad…">${esc(me?.comentario || '')}</textarea></label>
    </section>
    ${me && !closed ? '<div class="center"><button class="linkbtn" type="button" id="edel" style="color:var(--err)">Borrar mi evaluación</button></div>' : ''}
    ${closed ? `<div class="savebar"><div><div class="grow small">🔒 Evaluación cerrada${me ? ` · Tu nota: <b>${me.total}/${MAX_SCORE}</b>` : ' · No alcanzaste a evaluarlo'}</div>
      <a class="btn" href="#/participantes">Volver</a></div></div>` : `
    <div class="savebar"><div>
      <div class="total grow">Total <b id="tot">0</b> / ${MAX_SCORE}<div class="dots" id="dots" aria-hidden="true"></div><span id="faltan" class="small"></span></div>
      <button class="btn primary" type="button" id="esave">${me ? 'Actualizar' : 'Guardar evaluación'}</button>
    </div></div>`}`;
}
function bindEvaluate(pid) {
  const p = S.participants[pid];
  if (!p || p.deleted) return;
  $('#absentToggle')?.addEventListener('click', () => {
    const cur = S.participants[pid];
    const to = !cur.ausente;
    // Un servidor con el script antiguo descartaría la marca y los demás teléfonos no la verían
    if (isConfigured() && (S.apiVersion || 1) < 2) {
      toast('Primero hay que actualizar el script del servidor (Apps Script) para usar "No se presentó".', 'error');
      return;
    }
    const others = Object.values(S.evaluations).filter(e => e.participantId === pid && !e.deleted).length;
    if (to && !confirm(`¿Marcar a ${cur.nombre} como "No se presentó"?\n\n` +
      'No contará como pendiente para ningún jurado ni aparecerá en el ranking. Puedes deshacerlo si llega.' +
      (others ? `\n\nOjo: ya tiene ${others} evaluación(es); no se borran, pero dejan de contar mientras esté marcado.` : ''))) return;
    putParticipant(Object.assign({}, cur, { ausente: to }));
    if (to) {
      toast(`🚫 ${cur.nombre}: marcado como "No se presentó"`, 'ok');
      const n = nextPending(pid);
      go(n ? 'evaluar/' + encodeURIComponent(n.id) : 'participantes');
    } else {
      toast(`✓ ${cur.nombre} está presente: ya se puede evaluar`, 'ok');
      render();
    }
  });
  if (p.ausente) return;
  if (isClosed()) return;  // solo lectura
  const refresh = () => {
    $('#tot').textContent = totalOf(ui.scores);
    const missing = CRITERIA.filter(c => !ui.scores[c.key]).length;
    $('#faltan').textContent = missing ? `Faltan ${missing} criterio${missing > 1 ? 's' : ''}` : 'Completo ✓';
    $('#dots').innerHTML = CRITERIA.map(c => `<i class="${ui.scores[c.key] ? 'on' : ''}"></i>`).join('');
  };
  $$('.crit').forEach(sec => {
    sec.addEventListener('click', ev => {
      const btn = ev.target.closest('button[data-v]');
      if (!btn) return;
      ui.scores[sec.dataset.crit] = Number(btn.dataset.v);
      ui.formDirty = true;
      $$('button', sec).forEach(b => { const on = b === btn; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
      sec.classList.remove('missing');
      sec.classList.add('done');
      const crit = CRITERIA.find(c => c.key === sec.dataset.crit);
      $('[data-lvl]', sec).textContent = levelText(crit, ui.scores[crit.key]);
      if (navigator.vibrate) navigator.vibrate(12);
      refresh();
      // Avanza solo al siguiente criterio sin nota (o a las observaciones si ya están todos)
      const nextSec = $$('.crit').find(s => !ui.scores[s.dataset.crit]);
      setTimeout(() => {
        if (!sec.isConnected) return;  // ya se guardó o se cambió de pantalla
        if (nextSec) nextSec.scrollIntoView({ behavior: 'smooth', block: 'center' });
        else {
          $('#comentario')?.closest('.card').scrollIntoView({ behavior: 'smooth', block: 'center' });
          $('#esave')?.classList.add('pulse');
        }
      }, 180);
    });
  });
  $$('.crit').forEach(sec => { if (ui.scores[sec.dataset.crit]) sec.classList.add('done'); });
  $('#comentario').addEventListener('input', () => { ui.formDirty = true; });
  refresh();

  $('#esave').addEventListener('click', () => {
    const missing = CRITERIA.filter(c => !ui.scores[c.key]);
    if (missing.length) {
      missing.forEach(c => $(`.crit[data-crit="${c.key}"]`).classList.add('missing'));
      $(`.crit[data-crit="${missing[0].key}"]`).scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast('Falta puntuar: ' + missing.map(c => c.short).join(', '), 'error');
      return;
    }
    const scores = {};
    CRITERIA.forEach(c => { scores[c.key] = ui.scores[c.key]; });
    const wasUpdate = !!myEval(pid);
    putEvaluation({ id: evalId(pid), participantId: pid, judgeId: S.judge.id, judgeName: S.judge.name,
      scores, total: totalOf(scores), comentario: $('#comentario').value.trim(), deleted: false });
    ui.formDirty = false;
    showSavedConfirm(pid, totalOf(scores), wasUpdate);
  });

  $('#edel')?.addEventListener('click', () => {
    if (!confirm('¿Borrar tu evaluación de este participante?')) return;
    const e = S.evaluations[evalId(pid)];
    putEvaluation(Object.assign({}, e, { deleted: true }));
    ui.formDirty = false;
    toast('Evaluación borrada');
    render();
  });
}

/** Ventana de confirmación tras guardar una evaluación: muestra a quién se evaluó, la nota
 *  y si la planilla ya la recibió. El jurado decide cuándo pasar al siguiente. */
function showSavedConfirm(pid, total, wasUpdate) {
  $('#saved-modal')?.remove();
  const p = S.participants[pid];
  const next = nextPending(pid);
  const key = 'e:' + evalId(pid);
  const ps = presentParticipants();
  const done = ps.filter(x => myEval(x.id)).length;
  const wrap = document.createElement('div');
  wrap.id = 'saved-modal';
  wrap.className = 'modal-bg';
  wrap.innerHTML = `
    <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="saved-title">
      <div class="modal-check">✓</div>
      <h2 id="saved-title">${wasUpdate ? 'Evaluación actualizada' : 'Evaluación guardada'}</h2>
      <p class="modal-name">N° ${esc(p?.numero || '–')} · <b>${esc(p?.nombre || '')}</b></p>
      <p class="modal-total"><b>${total}</b> / ${MAX_SCORE} puntos</p>
      <p class="small" id="saved-sync"></p>
      <p class="small muted">Llevas <b>${done}</b> de <b>${ps.length}</b> participantes evaluados.</p>
      ${next
        ? `<button class="btn primary block" type="button" data-go="evaluar/${esc(encodeURIComponent(next.id))}">Evaluar siguiente: ${esc(next.nombre)} ›</button>
           <button class="btn block" type="button" data-go="participantes">Volver a la lista</button>`
        : `<p class="modal-done">🎉 ¡Evaluaste a todos los participantes!</p>
           <button class="btn primary block" type="button" data-go="resultados">Ver resultados</button>
           <button class="btn block" type="button" data-go="participantes">Volver a la lista</button>`}
    </div>`;
  document.body.appendChild(wrap);
  document.body.classList.add('modal-open');
  if (navigator.vibrate) navigator.vibrate([15, 60, 15]);

  // Estado del envío: se actualiza solo hasta que la planilla confirma recepción
  const syncLine = wrap.querySelector('#saved-sync');
  const paint = () => {
    if (!wrap.isConnected) return true;
    const pending = S.outbox.includes(key);
    if (!isConfigured()) syncLine.innerHTML = '📱 Guardada en este teléfono (modo local, sin planilla).';
    else if (!pending) syncLine.innerHTML = '<span class="ok-txt">☁️ ✓ Recibida en la planilla</span>';
    else if (!navigator.onLine) syncLine.innerHTML = '<span class="warn-txt">📱 Guardada en el teléfono. Sin internet: se enviará sola al volver la conexión.</span>';
    else syncLine.innerHTML = '<span class="muted">⏳ Guardada en el teléfono. Enviando a la planilla…</span>';
    return !pending;
  };
  paint();
  if (isConfigured() && navigator.onLine) sync(false);
  const iv = setInterval(() => { if (paint()) clearInterval(iv); }, 500);

  wrap.addEventListener('click', ev => {
    const b = ev.target.closest('[data-go]');
    if (!b) return;
    clearInterval(iv);
    wrap.remove();
    document.body.classList.remove('modal-open');
    go(b.dataset.go);
  });
  wrap.querySelector('.btn.primary')?.focus();
}

/* ================= Vista: mis evaluaciones ================= */
function minis(scores) {
  return `<div class="minis">${CRITERIA.map(c => `<span>${esc(c.short)} <b>${scores?.[c.key] || '–'}</b></span>`).join('')}</div>`;
}
function viewMine() {
  const ps = presentParticipants();
  const mine = ps.map(p => ({ p, e: myEval(p.id) })).filter(x => x.e).sort((a, b) => b.e.total - a.e.total || byNumero(a.p, b.p));
  const pending = ps.filter(p => !myEval(p.id));
  const avg = mine.length ? mine.reduce((s, x) => s + x.e.total, 0) / mine.length : null;
  return `
    <h1>Mis evaluaciones</h1>
    <p class="muted small">Jurado: ${esc(S.judge.name)}</p>
    <div class="stats">
      <div class="stat"><b>${mine.length}</b><span>Evaluados</span></div>
      <div class="stat"><b>${pending.length}</b><span>Pendientes</span></div>
      <div class="stat"><b>${fmt1(avg)}</b><span>Prom. que das</span></div>
    </div>
    ${mine.length ? `<ul class="list">${mine.map((x, i) => `<li><a class="row" href="#/evaluar/${encodeURIComponent(x.p.id)}">
        <span class="num">${i + 1}</span>
        <div class="grow"><strong>${esc(x.p.nombre)}</strong>${minis(x.e.scores)}</div>
        <div class="score"><b>${x.e.total}</b><small class="muted">/ ${MAX_SCORE}</small></div>
      </a></li>`).join('')}</ul>`
      : '<div class="empty"><b>Aún no evalúas a nadie</b>Elige un participante en la pestaña Participantes.</div>'}
    ${pending.length ? `<h2>Pendientes (${pending.length})</h2><ul class="list">${pending.map(p => `<li><a class="row" href="#/evaluar/${encodeURIComponent(p.id)}">
        <span class="num">${esc(p.numero || '–')}</span><div class="grow"><strong>${esc(p.nombre)}</strong></div>
        <span class="badge pend">Evaluar</span></a></li>`).join('')}</ul>` : ''}
    <div class="btn-row"><button class="btn" type="button" onclick="exportMine()">Descargar mis notas (Excel)</button></div>`;
}

/* ================= Vista: resultados generales ================= */
function absentNote() {
  const ab = activeParticipants().filter(p => p.ausente);
  return ab.length ? `<p class="small muted">🚫 No se presentaron (fuera del ranking): ${ab.map(p => `N° ${esc(p.numero || '–')} ${esc(p.nombre)}`).join(', ')}</p>` : '';
}
function viewResults() {
  const rows = computeResults();
  const judges = judgesSummary();
  const evaluated = rows.filter(r => r.n > 0);
  const info = !isConfigured()
    ? '<div class="notice warn">Modo local: solo se ven las evaluaciones de este teléfono. Configura la sincronización en Ajustes para ver las de todos los jurados.</div>'
    : `<div class="notice">Incluye a todos los jurados sincronizados. Última sincronización: <b>${fmtTime(S.lastSync)}</b>${S.outbox.length ? ` · ${S.outbox.length} cambio(s) tuyo(s) por enviar` : ''}</div>`;
  const incomplete = rows.filter(r => r.n && r.n < judges.length).length;
  const myLeft = rows.filter(r => !myEval(r.p.id)).length;
  // Al cerrar la evaluación, el ranking queda visible para todos.
  const locked = myLeft > 0 && !ui.revealResults && !isClosed();
  const judgesTable = judges.length ? `<h2>Avance por jurado</h2><div class="card"><div class="tablewrap"><table class="t">
        <thead><tr><th>Jurado</th><th>Evaluados</th><th>Último</th></tr></thead>
        <tbody>${judges.map(j => `<tr><td>${esc(j.name)}${j.id === S.judge.id ? ' (tú)' : ''}</td><td>${j.count} / ${rows.length}</td><td>${fmtTime(j.last)}</td></tr>`).join('')}</tbody>
      </table></div></div>` : '';
  const head = `
    <h1>Resultados generales</h1>
    ${info}
    <div class="stats">
      <div class="stat"><b>${evaluated.length}</b><span>Con evaluación</span></div>
      <div class="stat"><b>${judges.length}</b><span>Jurados</span></div>
      <div class="stat"><b>${activeEvals().length}</b><span>Evaluaciones</span></div>
    </div>`;
  // Para no influir en las notas, el ranking se muestra al terminar de evaluar a todos.
  if (locked) return `${head}
    <div class="card lock center">
      <div style="font-size:34px">🔒</div>
      <h3>El ranking se muestra cuando termines de evaluar</h3>
      <p class="small muted">Así las notas de los demás jurados no influyen en las tuyas. Te falta${myLeft > 1 ? 'n' : ''} <b>${myLeft}</b> participante${myLeft > 1 ? 's' : ''}.</p>
      ${nextPending() ? `<a class="btn primary block" href="#/evaluar/${encodeURIComponent(nextPending().id)}">▶ Seguir evaluando</a>` : ''}
      ${canManage() ? '<button class="linkbtn small" type="button" id="reveal" style="margin-top:10px">Coordinación: ver resultados igual</button>' : ''}
    </div>
    ${judgesTable}`;
  return `${head}
    ${absentNote()}
    ${isClosed() ? `<div class="notice closed"><b>🔒 Resultados finales:</b> la evaluación está cerrada.${incomplete ? ` ${incomplete} participante${incomplete > 1 ? 's quedaron' : ' quedó'} sin la nota de todos los jurados.` : ''}</div>`
    : incomplete ? `<div class="notice warn"><b>Ranking provisional:</b> ${incomplete} participante${incomplete > 1 ? 's aún no tienen' : ' aún no tiene'} la evaluación de todos los jurados.</div>` : ''}
    ${rows.length ? `<ul class="list rank">${rows.map(r => `<li><a class="row" href="#/detalle/${encodeURIComponent(r.p.id)}">
        <span class="place ${r.place && r.place <= 3 ? 'p' + r.place : ''}">${r.place ?? '–'}</span>
        <div class="grow"><strong>${esc(r.p.nombre)}</strong>
          <small>${r.n ? `${r.n} de ${judges.length} jurado${judges.length > 1 ? 's' : ''}` : 'Sin evaluaciones'}${r.p.numero ? ' · N° ' + esc(r.p.numero) : ''}${
            r.n && r.n < judges.length ? ` · <span class="warn-txt">faltan ${judges.length - r.n}</span>` : ''}</small>
          <div class="bar"><i style="width:${r.avg ? (r.avg / MAX_SCORE * 100).toFixed(1) : 0}%"></i></div></div>
        <div class="score"><b>${fmt1(r.avg)}</b><small class="muted">/ ${MAX_SCORE}</small></div>
      </a></li>`).join('')}</ul>`
      : '<div class="empty"><b>Sin participantes todavía</b></div>'}
    ${judgesTable}
    <div class="btn-row">
      <button class="btn" type="button" id="xrank">Descargar ranking (Excel)</button>
      <button class="btn" type="button" id="xdet">Descargar detalle por jurado</button>
    </div>`;
}
function bindResults() {
  $('#reveal')?.addEventListener('click', () => {
    if (!confirm('Verás las notas de todos los jurados.\n\nSi también eres jurado y aún te falta evaluar, esto puede influir en tus notas. ¿Mostrar igual?')) return;
    ui.revealResults = true; render(true);
  });
  $('#xrank')?.addEventListener('click', exportRanking);
  $('#xdet')?.addEventListener('click', exportDetail);
}

function viewDetail(pid) {
  const r = computeResults().find(x => x.p.id === pid);
  if (!r) return `<div class="empty"><b>Participante no encontrado</b><a href="#/resultados">Volver</a></div>`;
  if (!myEval(pid) && !ui.revealResults && !isClosed()) return `
    <p><a href="#/resultados">‹ Resultados</a></p>
    <div class="card lock center"><div style="font-size:34px">🔒</div>
      <h3>Evalúa primero a ${esc(r.p.nombre)}</h3>
      <p class="small muted">Verás las notas de los demás jurados después de entregar la tuya.</p>
      <a class="btn primary block" href="#/evaluar/${encodeURIComponent(pid)}">Evaluar ahora</a></div>`;
  const p = r.p;
  const table = r.n ? `<div class="card"><div class="tablewrap"><table class="t">
      <thead><tr><th>Criterio</th>${r.evals.map(e => `<th>${esc(e.judgeName)}</th>`).join('')}<th>Prom.</th></tr></thead>
      <tbody>${CRITERIA.map(c => `<tr><td>${esc(c.label)}</td>${r.evals.map(e => `<td>${e.scores?.[c.key] || '–'}</td>`).join('')}<td><b>${fmt1(r.crit[c.key])}</b></td></tr>`).join('')}</tbody>
      <tfoot><tr><td>Total (máx ${MAX_SCORE})</td>${r.evals.map(e => `<td>${totalOf(e.scores)}</td>`).join('')}<td>${fmt1(r.avg)}</td></tr></tfoot>
    </table></div></div>` : '<div class="empty"><b>Sin evaluaciones aún</b></div>';
  const comments = r.evals.filter(e => e.comentario);
  return `
    <p><a href="#/resultados">‹ Resultados</a></p>
    <div class="card person">
      <div style="display:flex;gap:12px;align-items:center">
        <span class="num">${r.place ?? '–'}°</span>
        <div class="grow"><h1>${esc(p.nombre)}</h1>
          <div class="meta">${esc([rutFormat(p.rut), p.tipo].filter(Boolean).join(' · '))}</div>
          <div class="meta">${esc([p.email, p.telefono].filter(Boolean).join(' · '))}</div></div>
        <div class="score"><b>${fmt1(r.avg)}</b><small class="muted">/ ${MAX_SCORE}</small></div>
      </div>
    </div>
    ${table}
    ${comments.length ? `<h2>Observaciones</h2><div class="card">${comments.map(e => `<div class="comment"><b>${esc(e.judgeName)}:</b> ${esc(e.comentario)}</div>`).join('')}</div>` : ''}
    <div class="btn-row"><a class="btn" href="#/evaluar/${encodeURIComponent(p.id)}">${myEval(p.id) ? 'Ver / editar mi evaluación' : 'Evaluar'}</a></div>`;
}

/* ================= Exportaciones (CSV para Excel en Chile: ';' + BOM) ================= */
const num2 = n => (n == null ? '' : (Math.round(n * 100) / 100).toString().replace('.', ','));
function csvCell(v) {
  let s = v == null ? '' : String(v);
  // Evita que Excel ejecute como fórmula un texto ingresado (ej: un nombre que empieza con "=")
  if (/^[=@\t\r]/.test(s) || /^[+\-](?![\d\s(])/.test(s)) s = "'" + s;
  return /[";\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
async function shareOrDownload(filename, content, type) {
  const blob = new Blob([content], { type });
  try {
    const file = new File([blob], filename, { type });
    if (navigator.canShare && navigator.canShare({ files: [file] }) && /iphone|ipad|android/i.test(navigator.userAgent)) {
      await navigator.share({ files: [file], title: filename });
      return;
    }
  } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function downloadCSV(filename, rows) {
  const csv = '﻿' + rows.map(r => r.map(csvCell).join(';')).join('\r\n');
  shareOrDownload(filename, csv, 'text/csv;charset=utf-8');
}
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');

function exportRanking() {
  const rows = computeResults();
  downloadCSV(`casting-ranking-${stamp()}.csv`, [
    ['Lugar', 'N°', 'Nombre', 'RUT', 'Email', 'Teléfono', 'Tipo', 'N° jurados', `Promedio (máx ${MAX_SCORE})`,
      ...CRITERIA.map(c => c.label + ' (prom.)'), 'Puntaje por jurado'],
    ...rows.map(r => [r.place ?? '', r.p.numero, r.p.nombre, rutFormat(r.p.rut), r.p.email, r.p.telefono, r.p.tipo,
      r.n, num2(r.avg), ...CRITERIA.map(c => num2(r.crit[c.key])), r.evals.map(e => `${e.judgeName}: ${totalOf(e.scores)}`).join(' | ')]),
  ]);
}
function exportDetail() {
  const ps = S.participants;
  const rows = activeEvals().sort((a, b) => byNumero(ps[a.participantId], ps[b.participantId]) || String(a.judgeName).localeCompare(String(b.judgeName), 'es'));
  downloadCSV(`casting-detalle-${stamp()}.csv`, [
    ['N°', 'Participante', 'RUT', 'Jurado', ...CRITERIA.map(c => c.label), 'Total', 'Observaciones', 'Fecha'],
    ...rows.map(e => { const p = ps[e.participantId];
      return [p.numero, p.nombre, rutFormat(p.rut), e.judgeName, ...CRITERIA.map(c => e.scores?.[c.key] || ''), totalOf(e.scores), e.comentario, fmtTime(e.updatedAt)]; }),
  ]);
}
function exportMine() {
  const rows = activeParticipants().map(p => ({ p, e: myEval(p.id) })).filter(x => x.e);
  downloadCSV(`casting-${norm(S.judge.name).replace(/[^a-z0-9]+/g, '-')}-${stamp()}.csv`, [
    ['N°', 'Participante', 'RUT', ...CRITERIA.map(c => c.label), 'Total', 'Observaciones'],
    ...rows.map(({ p, e }) => [p.numero, p.nombre, rutFormat(p.rut), ...CRITERIA.map(c => e.scores?.[c.key] || ''), totalOf(e.scores), e.comentario]),
  ]);
}
window.exportMine = exportMine;

/* ================= Vista: ajustes ================= */
function isIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
function isStandalone() { return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; }

function viewSettings() {
  const conf = isConfigured();
  const otherJudges = judgesSummary().filter(j => j.id !== S.judge.id);
  return `
    <h1>Ajustes</h1>

    <section class="card">
      <h3>Jurado</h3>
      <form id="jform" class="toolbar" style="margin-top:8px">
        <input name="name" value="${esc(S.judge.name)}" style="flex:1;min-height:46px;border:1px solid var(--line);border-radius:12px;padding:10px 12px">
        <button class="btn" type="submit">Guardar</button>
      </form>
      <p class="small muted">ID de este teléfono: <span class="mono">${esc(S.judge.id)}</span></p>
      ${otherJudges.length ? `<details><summary class="small">¿Ya evaluaste antes desde otro navegador o teléfono?</summary>
        <p class="small muted">Si reinstalaste la app o la abriste en otro navegador, elige tu nombre para recuperar tus evaluaciones y no aparecer duplicado.</p>
        <div class="btn-row">${otherJudges.map(j => `<button class="btn sm" type="button" data-adopt="${esc(j.id)}">${esc(j.name)} (${j.count})</button>`).join('')}</div>
      </details>` : ''}
    </section>

    ${conf ? `<section class="card ${S.isCoord ? 'coord' : ''}">
      <h3>Coordinación</h3>
      ${S.isCoord ? `
        <p class="small">✓ <b>Modo coordinación activo.</b> Puedes agregar, editar y eliminar participantes, y cerrar la evaluación.</p>
        <p class="small">Estado de la evaluación: <b>${isClosed() ? '🔒 Cerrada' : '🟢 Abierta'}</b></p>
        ${isClosed()
          ? '<button class="btn block" type="button" id="reopen">Reabrir evaluación</button>'
          : '<button class="btn danger block" type="button" id="closeEval">🔒 Cerrar evaluación</button><p class="small muted">Al cerrar, nadie puede modificar notas y el ranking final queda visible para todos los jurados.</p>'}
        <div class="btn-row"><button class="linkbtn small" type="button" id="coordOff">Salir del modo coordinación</button></div>`
      : `<p class="small muted">Solo para quien organiza el casting: activa el registro de participantes y el cierre de la evaluación.</p>
        <form id="coordform" class="toolbar" style="margin-top:8px" novalidate>
          <input name="pin" type="text" class="masked" inputmode="numeric" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="PIN de coordinación"
            style="flex:1;min-height:46px;border:1px solid var(--line);border-radius:12px;padding:10px 12px">
          <button class="btn" type="submit">Activar</button>
        </form>`}
    </section>` : ''}

    <section class="card">
      <h3>Sincronización entre jurados</h3>
      <p class="small muted">Con internet, las evaluaciones se juntan en una planilla de Google. Sin internet, quedan guardadas aquí y se envían solas al volver la conexión.</p>
      <p class="small">Estado: <b>${!conf ? 'No configurada (modo local)' : S.lastError ? 'Error: ' + esc(S.lastError) : S.lastSync ? 'Última sincronización ' + fmtTime(S.lastSync) : 'Configurada, sin sincronizar aún'}</b>
        · Pendientes por enviar: <b>${S.outbox.length}</b></p>
      <form id="cform" novalidate>
        <label class="field"><span>Código del evento o enlace</span>
          <input name="link" placeholder="Código que te dio el coordinador" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
        <details><summary class="small muted">Configurar manualmente</summary>
          <label class="field"><span>URL del servidor (Apps Script, termina en /exec)</span>
            <input name="url" value="${esc(S.config.url)}" inputmode="url" autocomplete="off"></label>
          <label class="field"><span>Código de acceso del evento</span>
            <input name="key" value="${esc(S.config.key)}" autocomplete="off"></label>
        </details>
        <div class="btn-row">
          <button class="btn primary" type="submit">Guardar y probar</button>
          ${conf ? '<button class="btn" type="button" id="syncnow">Sincronizar ahora</button>' : ''}
        </div>
      </form>
      ${conf ? `<div class="btn-row"><button class="btn" type="button" id="showshare">Compartir con otros jurados</button></div>
        <div id="sharebox" class="hidden" style="margin-top:12px">
          <p class="small muted">Los demás jurados escanean este QR (o abren el enlace) para quedar conectados. También pueden abrir la app y escribir el código del evento: <b class="mono" style="font-size:14px">${esc(S.config.key)}</b>. Compártelo solo con el jurado.</p>
          <div class="qr" id="qr"></div>
          <p class="mono" id="cfglink" style="margin-top:8px"></p>
          <div class="btn-row"><button class="btn" type="button" id="copylink">Copiar enlace</button>
            ${navigator.share ? '<button class="btn" type="button" id="sharelink">Enviar…</button>' : ''}</div>
        </div>` : ''}
    </section>

    <section class="card">
      <h3>Instalar en el teléfono</h3>
      ${isStandalone() ? '<p class="small">✓ La app está instalada y funciona sin internet.</p>'
        : isIOS() ? '<p class="small">En iPhone: abre esta página en <b>Safari</b>, toca <b>Compartir</b> ⬆️ y luego <b>“Agregar a inicio”</b>. Después ábrela desde el ícono.</p>'
        : `<p class="small">Instálala para usarla sin internet como una app más.</p>
           <button class="btn primary" type="button" id="install" ${ui.installPrompt ? '' : 'disabled'}>Instalar app</button>
           ${ui.installPrompt ? '' : '<p class="small muted">Si el botón está desactivado, usa el menú ⋮ del navegador → “Instalar app” o “Agregar a pantalla principal”.</p>'}`}
    </section>

    <section class="card">
      <h3>Respaldo</h3>
      <p class="small muted">Guarda o recupera todos los datos de este teléfono en un archivo. Útil para juntar evaluaciones sin internet.</p>
      <div class="btn-row">
        <button class="btn" type="button" id="backup">Exportar respaldo</button>
        <label class="btn">Importar respaldo<input type="file" id="restore" accept=".json,application/json" hidden></label>
      </div>
    </section>

    <section class="card">
      <h3>Zona de cuidado</h3>
      <button class="btn danger block" type="button" id="wipe">Borrar todos los datos de este teléfono</button>
    </section>

    <p class="center small muted">Casting Inacapito v${APP_VERSION} · Rúbrica: ${CRITERIA.length} criterios × 5 pts = ${MAX_SCORE} pts</p>`;
}
function bindSettings() {
  $('#jform').addEventListener('submit', ev => {
    ev.preventDefault();
    const name = ev.target.name.value.trim();
    if (!name) return toast('El nombre no puede quedar vacío');
    if (name === S.judge.name) return;
    S.judge.name = name;
    // Actualiza el nombre en las evaluaciones propias
    Object.values(S.evaluations).filter(e => e.judgeId === S.judge.id).forEach(e => {
      e.judgeName = name; e.updatedAt = now(); markDirty('e:' + e.id);
    });
    save(); scheduleSync(); toast('Nombre actualizado', 'ok'); render();
  });

  $$('[data-adopt]').forEach(b => b.addEventListener('click', () => {
    const j = judgesSummary().find(x => x.id === b.dataset.adopt);
    if (!j) return;
    if (!confirm(`¿Eres "${j.name}"? Seguirás con sus ${j.count} evaluación(es). Si en este teléfono ya evaluaste a alguien, se conserva la nota más reciente.`)) return;
    adoptJudge(j);
    toast('Listo: recuperaste tus evaluaciones', 'ok');
    render(true);
  }));

  $('#cform').addEventListener('submit', async ev => {
    ev.preventDefault();
    const f = ev.target;
    let cfg = null;
    if (f.link.value.trim()) {
      cfg = parseConfigText(f.link.value);
      if (!cfg) return toast('Código o enlace inválido', 'error');
    } else {
      const url = f.url.value.trim(), key = f.key.value.trim();
      if (!url && !key) { applyConfig({ url: '', key: '' }); toast('Sincronización desactivada'); return render(); }
      if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) return toast('La URL debe ser de script.google.com', 'error');
      if (!key) return toast('Falta el código de acceso', 'error');
      cfg = { url, key };
    }
    applyConfig(cfg);
    render(true);
    await sync(true);
    if (route().view === 'ajustes') render(true);
  });
  $('#syncnow')?.addEventListener('click', () => sync(true));

  $('#coordform')?.addEventListener('submit', async ev => {
    ev.preventDefault();
    const pin = ev.target.pin.value.trim();
    if (!pin) return toast('Escribe el PIN');
    if (!navigator.onLine) return toast('Necesitas internet para verificar el PIN', 'error');
    S.coordKey = pin; save();
    const okSync = await sync(false);
    if (!okSync) toast('No se pudo verificar: ' + (S.lastError || 'sin conexión'), 'error');
    else if (S.isCoord) toast('Modo coordinación activado ✓', 'ok');
    render(true);
  });
  $('#coordOff')?.addEventListener('click', () => {
    S.coordKey = ''; S.isCoord = false; save(); toast('Saliste del modo coordinación'); render(true);
  });
  const setClosed = async closed => {
    if (!navigator.onLine) return toast('Necesitas internet para esto', 'error');
    const okSync = await sync(false, { action: 'setClosed', closed });
    if (!okSync) return toast('No se pudo: ' + (S.lastError || 'intenta de nuevo'), 'error');
    toast(closed ? '🔒 Evaluación cerrada. El ranking final ya es visible para todos.' : 'Evaluación reabierta', 'ok');
    render(true);
  };
  $('#closeEval')?.addEventListener('click', () => {
    const left = judgesSummary().filter(j => j.count < presentParticipants().length);
    if (!confirm((left.length ? `Atención: ${left.length} jurado(s) aún no terminan de evaluar.\n\n` : '') +
      '¿Cerrar la evaluación? Nadie podrá modificar notas (puedes reabrirla después).')) return;
    setClosed(true);
  });
  $('#reopen')?.addEventListener('click', () => {
    if (confirm('¿Reabrir la evaluación? Los jurados podrán volver a modificar sus notas.')) setClosed(false);
  });

  $('#showshare')?.addEventListener('click', () => {
    const box = $('#sharebox');
    box.classList.toggle('hidden');
    if (box.classList.contains('hidden')) return;
    const link = configLink();
    $('#cfglink').textContent = link;
    try {
      const qr = qrcode(0, 'M'); qr.addData(link); qr.make();
      $('#qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    } catch (e) { $('#qr').textContent = 'No se pudo generar el QR'; }
  });
  $('#copylink')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(configLink()); toast('Enlace copiado', 'ok'); }
    catch { toast('No se pudo copiar; mantén presionado el enlace para copiarlo'); }
  });
  $('#sharelink')?.addEventListener('click', () => {
    navigator.share({ title: 'Casting Inacapito', text: 'Configuración para jurados del casting Inacapito:', url: configLink() }).catch(() => {});
  });

  $('#install')?.addEventListener('click', async () => {
    if (!ui.installPrompt) return;
    ui.installPrompt.prompt();
    await ui.installPrompt.userChoice.catch(() => {});
    ui.installPrompt = null; render(true);
  });

  $('#backup').addEventListener('click', () => {
    const data = { app: 'casting-inacapito', version: APP_VERSION, exportedAt: new Date().toISOString(),
      judge: S.judge, participants: Object.values(S.participants), evaluations: Object.values(S.evaluations) };
    shareOrDownload(`casting-respaldo-${norm(S.judge.name).replace(/[^a-z0-9]+/g, '-')}-${stamp()}.json`,
      JSON.stringify(data, null, 1), 'application/json');
  });
  $('#restore').addEventListener('change', async ev => {
    const file = ev.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (data.app !== 'casting-inacapito') throw new Error('El archivo no es un respaldo de esta app');
      const n = mergeRemote(data.participants || [], data.evaluations || [], true);
      save(); scheduleSync();
      toast(`Respaldo importado: ${n} registro(s) nuevos o actualizados`, 'ok');
      render();
    } catch (e) { toast('No se pudo importar: ' + e.message, 'error'); }
    ev.target.value = '';
  });

  $('#wipe').addEventListener('click', () => {
    const pend = S.outbox.length;
    if (!confirm((pend ? `ATENCIÓN: hay ${pend} cambio(s) sin enviar que se perderán.\n\n` : '') +
      '¿Borrar todos los datos de este teléfono? (No afecta la planilla compartida.)')) return;
    if (pend && !confirm('¿Seguro? Esta acción no se puede deshacer.')) return;
    localStorage.removeItem(STORE_KEY);
    S = defaultState();
    location.hash = '';
    render();
  });
}

/* ================= Inicio ================= */
function boot() {
  // Enlace de configuración recibido (#k=código, o el formato antiguo #cfg=...)
  if (/^#(cfg|k)=/.test(location.hash)) {
    const cfg = parseConfigText(location.hash);
    history.replaceState(null, '', location.pathname + location.search + '#/participantes');
    if (cfg) { applyConfig(cfg); setTimeout(() => toast('Configuración de sincronización aplicada ✓', 'ok'), 300); }
  }
  window.addEventListener('hashchange', () => {
    if (ui.formDirty && !confirm('Tienes cambios sin guardar. ¿Salir de todos modos?')) {
      // Restauramos la URL de la pantalla actual sin redibujarla (se conservan los datos
      // ingresados). replaceState no dispara hashchange y funciona igual si se usó el botón
      // "atrás" del teléfono o un enlace.
      history.replaceState(null, '', location.pathname + location.search + (ui.curHash || '#/participantes'));
      return;
    }
    // Si se navega con el botón "atrás" con la confirmación abierta, se cierra
    if ($('#saved-modal')) { $('#saved-modal').remove(); document.body.classList.remove('modal-open'); }
    render();
  });
  window.addEventListener('online', () => { updateChip(); scheduleSync(300); });
  window.addEventListener('offline', updateChip);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleSync(300); });
  setInterval(() => { if (document.visibilityState === 'visible' && navigator.onLine && isConfigured()) sync(false); }, 30000);
  $('#sync-chip').addEventListener('click', () => sync(true));

  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); ui.installPrompt = e;
    if (route().view === 'ajustes' && !ui.formDirty) render(true);
  });

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(err => console.warn('SW', err));
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  render();
  sync(false);
}
boot();
