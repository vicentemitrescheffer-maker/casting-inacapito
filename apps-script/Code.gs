/**
 * Casting Inacapito — servidor de resultados (Google Apps Script).
 *
 * Instalación (una sola vez, la hace el/la coordinador/a):
 *  1. Crear una Google Sheet nueva (ej: "Casting Inacapito – Resultados").
 *  2. Menú Extensiones › Apps Script. Borrar el contenido y pegar ESTE archivo completo.
 *  3. Cambiar CASTING_KEY (código del evento, para todos los jurados) y COORD_KEY
 *     (PIN de coordinación, solo para quien coordina) por valores propios.
 *  4. Guardar ▸ Implementar › Nueva implementación › tipo "Aplicación web":
 *       - Ejecutar como: Yo
 *       - Quién tiene acceso: Cualquier usuario
 *     Autorizar los permisos y copiar la URL que termina en /exec.
 *  5. En la app › Ajustes › "Configurar manualmente": pegar la URL y el código.
 *     Luego "Compartir con otros jurados" genera el QR para los demás teléfonos.
 *
 * Si modificas este código, usa Implementar › Gestionar implementaciones › Editar ›
 * Versión: "Nueva versión" para que la misma URL tome los cambios.
 */

// ⚠️ ANTES DE GUARDAR: pon en las 2 líneas de abajo el código del evento y el PIN que ya tienes
//    en el script publicado. Si quedan 'CAMBIA-ESTE-…', la app deja de sincronizar.
const CASTING_KEY = 'CAMBIA-ESTE-CODIGO';   // código del evento (todos los jurados)
const COORD_KEY = 'CAMBIA-ESTE-PIN';        // PIN de coordinación (solo quien coordina)
// Con PIN de coordinación: agregar/editar/eliminar participantes y cerrar/reabrir la evaluación.
// Sin él (jurados): solo pueden crear o modificar evaluaciones, y solo las hechas antes del cierre.
// (El servidor no comprueba que la evaluación sea del jurado que la envía: la app lo hace.)

const CRITERIA = [
  ['entrada', 'Entrada triunfal'],
  ['saludo', 'Saludo'],
  ['pose', 'Pose fotos'],
  ['ambienta', 'Ambientación (ferias, colaboraciones)'],
  ['carisma', 'Carisma'],
  ['baile', 'Baile'],
];
const MAX_SCORE = CRITERIA.length * 5;

// carrera y sede ya no se ingresan en la app, pero se mantienen en la hoja "Participantes"
// para no desordenar las columnas de una planilla existente.
// "ausente" (No se presentó) va al final para no correr las columnas de una planilla existente.
const P_COLS = ['id', 'numero', 'nombre', 'rut', 'email', 'telefono', 'tipo', 'carrera', 'sede',
                'createdBy', 'createdAt', 'updatedAt', 'deleted', 'ausente'];
const BOOL_COLS = ['deleted', 'ausente'];
const API_VERSION = 2;   // 2 = soporta "No se presentó"; la app lo revisa antes de usarlo
const P_NUM = ['createdAt', 'updatedAt'];
const E_COLS = ['id', 'participantId', 'judgeId', 'judgeName']
  .concat(CRITERIA.map(c => c[0]))
  .concat(['total', 'comentario', 'updatedAt', 'deleted']);
const E_NUM = CRITERIA.map(c => c[0]).concat(['total', 'updatedAt']);

function doGet() {
  return out_({ ok: true, app: 'casting-inacapito', msg: 'Servidor activo. Usa la app para sincronizar.' });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); }
  catch (err) { return out_({ ok: false, error: 'Solicitud inválida' }); }

  if (CASTING_KEY === 'CAMBIA-ESTE-CODIGO') return out_({ ok: false, error: 'El servidor no tiene configurado su código (CASTING_KEY)' });
  if (!req || req.key !== CASTING_KEY) return out_({ ok: false, error: 'Código de acceso incorrecto' });

  const props = PropertiesService.getScriptProperties();
  const isCoord = COORD_KEY !== 'CAMBIA-ESTE-PIN' && !!req.coordKey && req.coordKey === COORD_KEY;

  // Consulta sin cambios (la gran mayoría: cada teléfono pregunta cada 30 s): no hace fila
  // con el bloqueo y responde desde la caché, sin leer la planilla. Mucho más rápido.
  const hasWrites = (req.participants || []).length || (req.evaluations || []).length || req.action === 'setClosed';
  if (!hasWrites) {
    try {
      const closed = props.getProperty('closed') === 'true';
      let snap = cacheGet_();
      if (!snap) {
        // Se lee con el bloqueo tomado: si un guardado ocurriera entre la lectura y el
        // cachePut_, la caché quedaría con la copia vieja hasta CACHE_TTL.
        const rlock = LockService.getScriptLock();
        let locked = false;
        try { rlock.waitLock(10000); locked = true; } catch (err) { /* se lee igual, sin guardar caché */ }
        try {
          snap = locked ? cacheGet_() : null;   // otro pudo llenarla mientras esperábamos
          if (!snap) {
            const ss = SpreadsheetApp.getActiveSpreadsheet();
            snap = snapshot_(readRows_(sheet_(ss, 'Participantes', P_COLS), P_COLS, P_NUM).rows,
                             readRows_(sheet_(ss, 'Evaluaciones', E_COLS), E_COLS, E_NUM).rows);
            if (locked) cachePut_(snap);
          }
        } finally { if (locked) rlock.releaseLock(); }
      }
      return withSnapshot_({ ok: true, apiVersion: API_VERSION, serverTime: Date.now(), closed: closed, isCoord: isCoord, rejected: [] }, snap);
    } catch (err) {
      return out_({ ok: false, error: String((err && err.message) || err) });
    }
  }

  const lock = LockService.getScriptLock();
  try { lock.waitLock(25000); }
  catch (err) { return out_({ ok: false, error: 'Servidor ocupado, se reintentará' }); }

  try {

    if (req.action === 'setClosed') {
      if (!isCoord) return out_({ ok: false, error: 'PIN de coordinación incorrecto' });
      props.setProperty('closed', req.closed ? 'true' : '');
      props.setProperty('closedAt', req.closed ? String(Date.now()) : '');
    }
    const closed = props.getProperty('closed') === 'true';
    // Hora del cierre: se aceptan las notas hechas ANTES (por ejemplo, guardadas sin señal o
    // enviadas junto con la orden de cierre). Si no hay hora (cierre antiguo), se rechaza todo.
    const closedAt = Number(props.getProperty('closedAt')) || 0;

    // Permisos: lo que no está permitido se rechaza y se informa a la app para que lo revierta.
    const rejected = [];
    let participants = req.participants || [];
    let evaluations = req.evaluations || [];
    if (!isCoord && participants.length) {
      participants.forEach(x => rejected.push({ type: 'p', id: x && x.id, reason: 'coord' }));
      participants = [];
    }
    if (closed && evaluations.length) {
      evaluations = evaluations.filter(x => {
        if (closedAt && x && Number(x.updatedAt) > 0 && Number(x.updatedAt) <= closedAt) return true;
        rejected.push({ type: 'e', id: x && x.id, reason: 'closed' });
        return false;
      });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const pSh = sheet_(ss, 'Participantes', P_COLS);
    const eSh = sheet_(ss, 'Evaluaciones', E_COLS);

    const p = upsert_(pSh, P_COLS, P_NUM, participants.map(cleanP_));
    const ev = upsert_(eSh, E_COLS, E_NUM, evaluations.map(flatE_));
    if (p.changed || ev.changed || req.action === 'setClosed' || !ss.getSheetByName('Resultados')) writeResults_(ss, p.rows, ev.rows, closed);
    hideDeleted_(pSh, p.rows);
    hideDeleted_(eSh, ev.rows);

    const snap = snapshot_(p.rows, ev.rows);
    cachePut_(snap);
    return withSnapshot_({ ok: true, apiVersion: API_VERSION, serverTime: Date.now(), closed: closed, isCoord: isCoord, rejected: rejected }, snap);
  } catch (err) {
    return out_({ ok: false, error: String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}

/* ---------- Hojas ---------- */
function sheet_(ss, name, cols) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else if (sh.getLastColumn() < cols.length) {
    // Planilla de una versión anterior: agrega los encabezados de las columnas nuevas
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
  }
  return sh;
}

function rowToObj_(row, cols, numCols) {
  const o = {};
  cols.forEach((c, i) => {
    let v = row[i];
    if (BOOL_COLS.indexOf(c) >= 0) v = v === true || String(v).toLowerCase() === 'true';
    else if (numCols.indexOf(c) >= 0) v = Number(v) || 0;
    else v = v == null ? '' : String(v);
    o[c] = v;
  });
  return o;
}

function toCell_(v, isNum, col) {
  if (BOOL_COLS.indexOf(col) >= 0) return v === true || String(v).toLowerCase() === 'true' ? 'true' : '';
  if (v === undefined || v === null) return '';
  if (isNum) { const n = Number(v); return isFinite(n) ? n : ''; }
  const s = String(v);
  return s.charAt(0) === '=' ? ' ' + s : s; // evita que un texto se interprete como fórmula
}

/** Lee una hoja: una fila por id (gana el updatedAt más reciente) y sin filas vacías.
 *  dirty = la hoja tenía filas vacías o ids repetidos (por ejemplo, tras editarla a mano). */
function readRows_(sh, cols, numCols) {
  const last = sh.getLastRow();
  const values = last > 1 ? sh.getRange(2, 1, last - 1, cols.length).getValues() : [];
  const rows = [], idx = {};
  values.forEach(r => {
    const o = rowToObj_(r, cols, numCols);
    if (!o.id) return;
    const i = idx[o.id];
    if (i === undefined) { idx[o.id] = rows.length; rows.push(o); }
    else if (o.updatedAt > rows[i].updatedAt) rows[i] = o;
  });
  return { rows: rows, idx: idx, used: values.length, dirty: rows.length !== values.length };
}

/** Inserta o actualiza por id; gana el registro con updatedAt más reciente. */
function upsert_(sh, cols, numCols, items) {
  const read = readRows_(sh, cols, numCols);
  const rows = read.rows, idx = read.idx;

  let changed = read.dirty;   // si hay filas vacías o repetidas, se reescribe la hoja compactada
  items.forEach(it => {
    if (!it || !it.id) return;
    const i = idx[it.id];
    if (i === undefined) { idx[it.id] = rows.length; rows.push(it); changed = true; }
    else if (Number(it.updatedAt || 0) > Number(rows[i].updatedAt || 0)) { rows[i] = it; changed = true; }
  });

  if (changed && rows.length) {
    // Columnas de texto en formato "texto plano" (RUT, teléfonos, N° no se convierten a número)
    cols.forEach((c, ci) => {
      if (numCols.indexOf(c) < 0) sh.getRange(2, ci + 1, rows.length, 1).setNumberFormat('@');
    });
    const data = rows.map(o => cols.map(c => toCell_(o[c], numCols.indexOf(c) >= 0, c)));
    sh.getRange(2, 1, data.length, cols.length).setValues(data);
  }
  if (changed && read.used > rows.length) {
    // Borra las filas que sobran al final (si no, la última quedaría repetida)
    sh.getRange(2 + rows.length, 1, read.used - rows.length, cols.length).clearContent();
  }
  // Normaliza a la forma que entiende la app
  return { rows: rows.map(o => rowToObj_(cols.map(c => o[c]), cols, numCols)), changed: changed };
}

/** Oculta (sin borrar) las filas marcadas como borradas, para que la hoja se lea limpia.
 *  Los datos siguen ahí: los teléfonos los necesitan para saber qué se borró.
 *  Para verlas: selecciona las filas alrededor › clic derecho › "Mostrar filas". */
function hideDeleted_(sh, rows) {
  try {
    if (!rows.length) return;
    sh.showRows(2, rows.length);
    let start = -1;
    for (let i = 0; i <= rows.length; i++) {
      const del = i < rows.length && rows[i].deleted === true;
      if (del && start < 0) start = i;
      if (!del && start >= 0) { sh.hideRows(2 + start, i - start); start = -1; }
    }
  } catch (err) { /* ocultar es solo visual: nunca debe impedir guardar */ }
}

function cleanP_(p) {
  const o = {};
  P_COLS.forEach(c => { o[c] = p[c]; });
  return o;
}
function flatE_(e) {
  const o = { id: e.id, participantId: e.participantId, judgeId: e.judgeId, judgeName: e.judgeName,
              comentario: e.comentario, updatedAt: e.updatedAt, deleted: e.deleted };
  let total = 0;
  CRITERIA.forEach(c => {
    const v = Number(e.scores && e.scores[c[0]]);
    o[c[0]] = v >= 1 && v <= 5 ? v : '';
    total += v >= 1 && v <= 5 ? v : 0;
  });
  o.total = total;
  return o;
}
function unflatE_(o) {
  const scores = {};
  CRITERIA.forEach(c => { scores[c[0]] = Number(o[c[0]]) || 0; });
  return { id: o.id, participantId: o.participantId, judgeId: o.judgeId, judgeName: o.judgeName,
           scores: scores, total: o.total, comentario: o.comentario, updatedAt: o.updatedAt, deleted: o.deleted };
}

/* ---------- Hoja "Resultados" (ranking) ---------- */
function writeResults_(ss, pRows, eRows, closed) {
  const byP = {};
  eRows.filter(e => !e.deleted).forEach(e => { (byP[e.participantId] = byP[e.participantId] || []).push(e); });
  const res = pRows.filter(p => !p.deleted && !p.ausente).map(p => {
    const es = byP[p.id] || [];
    const n = es.length;
    const avg = n ? es.reduce((s, e) => s + Number(e.total || 0), 0) / n : null;
    const crit = CRITERIA.map(c => (n ? es.reduce((s, e) => s + Number(e[c[0]] || 0), 0) / n : null));
    return { p: p, n: n, avg: avg, crit: crit, detalle: es.map(e => e.judgeName + ': ' + e.total).join(' | ') };
  });
  res.sort((a, b) => ((b.avg == null ? -1 : b.avg) - (a.avg == null ? -1 : a.avg)) || (b.n - a.n) ||
                     String(a.p.nombre).localeCompare(String(b.p.nombre)));

  const r2 = x => (x == null ? '' : Math.round(x * 100) / 100);
  const header = ['Lugar', 'N°', 'Nombre', 'RUT', 'Email', 'Teléfono', 'Tipo', 'N° jurados',
                  'Promedio (máx ' + MAX_SCORE + ')'].concat(CRITERIA.map(c => c[1] + ' (prom.)')).concat(['Puntaje por jurado']);
  let place = 0, prev = null;
  const data = res.map((r, i) => {
    let lugar = '';
    if (r.avg != null) {
      if (prev == null || Math.abs(r.avg - prev) > 1e-9) place = i + 1;
      prev = r.avg; lugar = place;
    }
    return [lugar, r.p.numero, r.p.nombre, r.p.rut, r.p.email, r.p.telefono, r.p.tipo, r.n, r2(r.avg)]
      .concat(r.crit.map(r2)).concat([r.detalle])
      .map(v => (typeof v === 'string' && v.charAt(0) === '=' ? ' ' + v : v));
  });
  // Los que no se presentaron van al final, fuera del ranking
  pRows.filter(p => !p.deleted && p.ausente)
    .sort((a, b) => (Number(a.numero) || 0) - (Number(b.numero) || 0))
    .forEach(p => {
      data.push(['No se presentó', p.numero, p.nombre, p.rut, p.email, p.telefono, p.tipo, '', '']
        .concat(CRITERIA.map(() => '')).concat([''])
        .map(v => (typeof v === 'string' && v.charAt(0) === '=' ? ' ' + v : v)));
    });

  let sh = ss.getSheetByName('Resultados');
  if (!sh) { sh = ss.insertSheet('Resultados', 0); }
  sh.clear();
  sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold').setBackground('#c8102e').setFontColor('#ffffff');
  sh.setFrozenRows(1);
  if (data.length) {
    sh.getRange(2, 2, data.length, 6).setNumberFormat('@'); // N° a Tipo como texto
    sh.getRange(2, 1, data.length, header.length).setValues(data);
  }
  sh.getRange(data.length + 3, 1).setValue((closed ? 'EVALUACIÓN CERRADA · ' : 'Evaluación abierta (provisional) · ') +
    'Actualizado: ' + Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'dd-MM-yyyy HH:mm'));
  sh.autoResizeColumns(1, header.length);
}

/* ---------- Caché (copia rápida de participantes y evaluaciones) ----------
 * Se renueva en cada guardado. Si editas la planilla a mano, los teléfonos verán el cambio
 * en máximo CACHE_TTL segundos (o de inmediato si alguien guarda una evaluación). */
const CACHE_KEY = 'snapshot_v1';
const CACHE_TTL = 300;

function snapshot_(pRows, eRows) {
  return JSON.stringify({ participants: pRows, evaluations: eRows.map(unflatE_) });
}
function cacheGet_() {
  try { return CacheService.getScriptCache().get(CACHE_KEY); } catch (err) { return null; }
}
function cachePut_(snap) {
  try {
    const c = CacheService.getScriptCache();
    if (snap.length < 95000) c.put(CACHE_KEY, snap, CACHE_TTL); else c.remove(CACHE_KEY);  // límite de 100 KB
  } catch (err) { /* sin caché: se lee la planilla */ }
}
/** Une el encabezado de la respuesta con la copia (ya en JSON) sin volver a procesarla. */
function withSnapshot_(head, snap) {
  const h = JSON.stringify(head);
  return ContentService.createTextOutput(h.slice(0, -1) + ',' + snap.slice(1)).setMimeType(ContentService.MimeType.JSON);
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
