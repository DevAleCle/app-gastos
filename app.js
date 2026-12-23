'use strict';
/*
 * Los datos viven solo en este dispositivo (IndexedDB).
 * Los montos se guardan en centavos (enteros) para evitar errores de redondeo.
 * Los movimientos se agrupan en ciclos { id, inicio, fin, cerrado }, que van de un cobro al siguiente.
 * El campo 'mes' de un movimiento es el id de su ciclo ('2026-12' en los datos de la versión 1).
 * Un ciclo se guarda recién cuando se carga su ingreso, el movimiento de clase 'inicial'.
 * 'cerrado' indica que se terminó a mano, antes de su fecha de fin.
 */

const $ = (sel) => document.querySelector(sel);
const vista = $('#vista');
const dlg = $('#dlg');
const CLASES = ['inicial', 'extra', 'gasto'];
const MAX_CENTAVOS = 1e14;
// Se distinguen entre sí y sobre fondo claro u oscuro. Sin rojos: el rojo identifica a los gastos.
const COLORES = ['#377ee3', '#388a08', '#c849c1', '#95777f', '#aa9117', '#0a7e81', '#a07ff5', '#db640e', '#804fe0', '#4b9fba', '#7e6e2a', '#25a473', '#6668a2', '#d275a6'];

let estado;
let ruta = { nombre: 'inicio' };
let edicion = null; // { id, clase, mes } del formulario abierto
let mesMostrado;

// ---------- Utilidades ----------
const dos = (n) => String(n).padStart(2, '0');
const nuevoId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const iso = (d) => `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}`;
const aFecha = (f) => { const [a, m, d] = f.split('-').map(Number); return new Date(a, m - 1, d); };
const hoy = () => iso(new Date());
const sumarDias = (f, n) => { const d = aFecha(f); d.setDate(d.getDate() + n); return iso(d); };
const diasEntre = (a, b) => Math.round((aFecha(b) - aFecha(a)) / 864e5);
// Día 'dia' del mes m (1 a 12, o más para los años siguientes); si no existe, el último de ese mes.
const diaEn = (a, m, dia) => iso(new Date(a, m - 1, Math.min(dia, new Date(a, m, 0).getDate())));
const ultimoDia = (mes) => { const [a, m] = mes.split('-').map(Number); return `${mes}-${dos(new Date(a, m, 0).getDate())}`; };
const nombreCiclo = ({ inicio, fin }) => {
  const d = aFecha(inicio), h = aFecha(fin);
  if (inicio.endsWith('-01') && fin === ultimoDia(inicio.slice(0, 7))) {
    return `${d.toLocaleDateString('es-AR', { month: 'long' })} ${d.getFullYear()}`;
  }
  const corta = (x) => `${x.getDate()} ${x.toLocaleDateString('es-AR', { month: 'short' }).replace('.', '')}`;
  return `${corta(d)} – ${corta(h)} ${h.getFullYear()}`;
};
const nombreMes = (id) => nombreCiclo(ciclo(id));
const fechaCorta = (f) => `${f.slice(8)}/${f.slice(5, 7)}`;

function plata(centavos) {
  const dec = centavos % 100 ? 2 : 0;
  const n = (Math.abs(centavos) / 100).toLocaleString('es-AR', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  return `${centavos < 0 ? '−' : ''}$ ${n}`;
}

// Acepta 10000 | 10.000 | 10.000,50 | 10000,5 | 10.5. Devuelve centavos, o null si no es válido.
function leerMonto(texto) {
  let t = texto.replace(/[\s$]/g, '');
  if (/^\d{1,3}(\.\d{3})+(,\d{0,2})?$/.test(t)) t = t.replace(/\./g, '');
  t = t.replace(',', '.');
  if (!/^\d+(\.\d{0,2})?$/.test(t)) return null;
  const centavos = Math.round(Number(t) * 100);
  return centavos > 0 && centavos <= MAX_CENTAVOS ? centavos : null;
}

// ---------- Modal propio (en lugar de alert, confirm y prompt) ----------
// Devuelve una promesa: null si se cancela; si se acepta, el texto del campo, o true si no hay campo.
function abrirModal({ titulo, texto = '', boton, destructivo = false, cancelable = true, valor, validar, numerico = false }) {
  const modal = $('#modal'), campo = $('#m-campo'), conCampo = valor !== undefined;
  if (modal.open) modal.close();
  $('#m-titulo').textContent = titulo;
  $('#m-texto').textContent = texto;
  $('#m-texto').hidden = !texto;
  $('#m-error').textContent = '';
  $('#m-si').textContent = boton;
  $('#m-si').classList.toggle('destructivo', destructivo);
  $('#m-no').hidden = !cancelable;
  campo.hidden = !conCampo;
  campo.value = conCampo ? valor : '';
  campo.inputMode = numerico ? 'numeric' : 'text';
  return new Promise((ok) => {
    let resultado = null;
    $('#m-no').onclick = () => modal.close();
    $('#form-modal').onsubmit = (e) => {
      e.preventDefault();
      e.stopPropagation(); // no pasa por el manejador general de formularios
      const texto = campo.value.trim();
      const error = conCampo && validar(texto);
      if (error) { $('#m-error').textContent = error; campo.focus(); return; }
      resultado = conCampo ? texto : true;
      modal.close();
    };
    modal.onclose = () => { if (!modal.open) ok(resultado); };
    modal.showModal();
    if (conCampo) campo.focus();
  });
}
const avisar = (titulo, texto) => abrirModal({ titulo, texto, boton: 'Entendido', cancelable: false });

// ---------- Almacenamiento ----------
function abrirDB() {
  return new Promise((ok, mal) => {
    const r = indexedDB.open('gastos', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('datos');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
}
const conexion = abrirDB();

async function leerEstado() {
  const db = await conexion;
  return new Promise((ok, mal) => {
    const r = db.transaction('datos').objectStore('datos').get('estado');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
}

async function escribir(clave, valor) {
  const db = await conexion;
  await new Promise((ok, mal) => {
    const tx = db.transaction('datos', 'readwrite');
    tx.objectStore('datos').put(valor, clave);
    tx.oncomplete = ok;
    tx.onerror = tx.onabort = () => mal(tx.error);
  });
}

// Primero guarda y recién después actualiza la pantalla: lo que se ve siempre está guardado.
async function guardar(nuevo) {
  try { await escribir('estado', nuevo); }
  catch (e) {
    await avisar('No se pudo guardar', (e && e.message) || '');
    return false;
  }
  estado = nuevo;
  pintar();
  return true;
}

// ---------- Colores de los tipos ----------
// Devuelve un color que no use ningún tipo, ni siquiera los borrados que siguen en el historial.
function colorLibre(tipos, alAzar) {
  const usados = new Set(tipos.map((t) => t.color));
  const libres = COLORES.filter((c) => !usados.has(c));
  if (libres.length) return libres[alAzar ? Math.floor(Math.random() * libres.length) : 0];
  let color; // paleta agotada: inventa uno nuevo, también lejos del rojo
  do {
    const tono = 40 + Math.random() * 290, luz = 0.38 + Math.random() * 0.14;
    const canal = (n) => { const k = (n + tono / 30) % 12; return luz - 0.6 * Math.min(luz, 1 - luz) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
    color = '#' + [0, 8, 4].map((n) => Math.round(canal(n) * 255).toString(16).padStart(2, '0')).join('');
  } while (usados.has(color));
  return color;
}
// Completa los tipos sin color (datos o backups de versiones anteriores), sin repetir.
function conColores(e) {
  const tipos = [];
  for (const t of e.tipos) {
    const sirve = /^#[0-9a-f]{6}$/.test(t.color) && !tipos.some((x) => x.color === t.color);
    tipos.push({ ...t, color: sirve ? t.color : colorLibre([...tipos, ...e.tipos]) });
  }
  return { ...e, tipos };
}

// Versión 1: los ciclos eran siempre meses calendario y no se guardaban.
function migrar(e) {
  if (e.version !== 1) return e;
  const ciclos = [...new Set(e.movimientos.map((m) => m.mes))].sort()
    .map((id) => ({ id, inicio: `${id}-01`, fin: ultimoDia(id), cerrado: false }));
  return { ...e, version: 2, diaCobro: 1, ciclos };
}

const estadoInicial = () => ({
  version: 2,
  ultimoBackup: null,
  tipos: ['Supermercado', 'Transporte', 'Servicios', 'Salidas', 'Salud', 'Otros']
    .map((nombre) => ({ id: nuevoId(), nombre, archivado: false })),
  movimientos: [],
  fijosRevisados: null, // último ciclo en el que ya se decidió qué gastos fijos repetir
  diaCobro: 1,
  ciclos: [], // del más viejo al más nuevo
});

// ---------- Ciclos ----------
const MIN_DIAS = 15; // un cobro a menos días del inicio es el mismo que abrió el ciclo, adelantado o atrasado

// Fin de un ciclo: el día anterior al primer cobro posterior a 'despuesDe'.
function finDe(inicio, despuesDe, dia = estado.diaCobro) {
  const [a, m] = inicio.split('-').map(Number);
  for (let i = 0; ; i++) {
    const cobro = diaEn(a, m + i, dia);
    if (cobro > despuesDe && diasEntre(inicio, cobro) >= MIN_DIAS) return sumarDias(cobro, -1);
  }
}
const ultimoCiclo = () => estado.ciclos[estado.ciclos.length - 1];

// El ciclo en curso. Si el último terminó, devuelve el que sigue, que se guarda al cargar su ingreso.
function cicloActual() {
  const ultimo = ultimoCiclo();
  if (ultimo && !ultimo.cerrado && hoy() <= ultimo.fin) return ultimo;
  let inicio;
  if (ultimo) inicio = ultimo.cerrado ? ultimo.fin : sumarDias(ultimo.fin, 1);
  else {
    const [a, m] = hoy().split('-').map(Number);
    inicio = diaEn(a, m, estado.diaCobro);
    if (inicio > hoy()) inicio = diaEn(a, m - 1, estado.diaCobro);
  }
  let fin = finDe(inicio, inicio);
  while (fin < hoy()) { inicio = sumarDias(fin, 1); fin = finDe(inicio, inicio); } // ciclos salteados
  return { id: inicio, inicio, fin, cerrado: false };
}
const mesActual = () => cicloActual().id;
const ciclo = (id) => estado.ciclos.find((c) => c.id === id) || cicloActual();

// Cambia un ciclo; los movimientos con fecha posterior a su nuevo fin pasan a ese día.
function conCiclo(e, id, cambios) {
  const fin = cambios.fin;
  return { ...e,
    ciclos: e.ciclos.map((c) => (c.id === id ? { ...c, ...cambios } : c)),
    movimientos: e.movimientos.map((m) => (m.mes === id && m.fecha > fin ? { ...m, fecha: fin } : m)) };
}
const avisoPosteriores = (id, fin) => {
  const n = movsDe(id).filter((m) => m.fecha > fin).length;
  return n ? ` Movimientos con fecha posterior, que pasan al ${fechaCorta(fin)}: ${n}.` : '';
};

// ---------- Cálculos ----------
const movsDe = (mes) => estado.movimientos.filter((m) => m.mes === mes);
const abierto = (mes) => estado.movimientos.some((m) => m.mes === mes && m.clase === 'inicial');
const mesesCargados = () => estado.ciclos.map((c) => c.id).reverse(); // del más nuevo al más viejo
const punto = (id) => `<i class="punto" style="background:${colorTipo(id)}"></i>`;
const colorTipo = (id) => (estado.tipos.find((t) => t.id === id) || { color: 'var(--suave)' }).color;
const nombreTipo = (id) => (estado.tipos.find((t) => t.id === id) || { nombre: 'Sin tipo' }).nombre;

function totales(mes) {
  let ingresos = 0, gastos = 0, fijos = 0;
  for (const m of movsDe(mes)) {
    if (m.clase !== 'gasto') { ingresos += m.monto; continue; }
    gastos += m.monto;
    if (m.fijo) fijos += m.monto;
  }
  return { ingresos, gastos, fijos, variables: gastos - fijos, saldo: ingresos - gastos };
}
// Lo que sobró (o faltó) en los ciclos cerrados. No se suma al disponible.
const mesesCerrados = () => { const actual = mesActual(); return mesesCargados().filter((m) => m !== actual); };
const acumulado = () => mesesCerrados().reduce((s, m) => s + totales(m).saldo, 0);

// Gastos fijos del último mes cargado, mientras no se haya decidido si repetirlos en el actual.
function fijosPendientes() {
  const mes = mesActual();
  if (!abierto(mes) || estado.fijosRevisados === mes) return [];
  const anterior = mesesCerrados()[0];
  return anterior ? movsDe(anterior).filter((m) => m.fijo).sort((a, b) => a.fecha.localeCompare(b.fecha)) : [];
}
// El mismo día del mes, ubicado dentro del ciclo.
function mismoDia(fecha, { inicio, fin }) {
  const [a, m] = inicio.split('-').map(Number);
  for (let i = 0; ; i++) {
    const f = diaEn(a, m + i, Number(fecha.slice(8)));
    if (f > fin) return fin;
    if (f >= inicio) return f;
  }
}
const montoEditable = (centavos) => (centavos / 100).toLocaleString('es-AR', { maximumFractionDigits: 2 });

// ---------- Vistas ----------
const htmlAcumulado = () => {
  const a = acumulado();
  return `<div class="panel acumulado"><span>Acumulado<br><span class="suave">Ciclos anteriores, no se suma al disponible</span></span>
    <b id="acumulado" class="num ${a < 0 ? 'negativo' : ''}">${plata(a)}</b></div>`;
};

const htmlBarra = (nombre, monto, total, color = 'var(--suave)') => `
  <div class="tipo"><div class="fila"><span>${esc(nombre)}</span>
    <span class="num">${plata(monto)} <span class="suave">${Math.round(monto / total * 100)}%</span></span></div>
    <div class="barra"><i style="width:${monto / total * 100}%;background:${color}"></i></div></div>`;

function htmlMes(mes, conAcumulado) {
  const t = totales(mes);
  const movs = movsDe(mes).sort((a, b) => b.fecha.localeCompare(a.fecha) || b.creado - a.creado);
  const porTipo = new Map();
  for (const m of movs) if (m.clase === 'gasto') porTipo.set(m.tipo, (porTipo.get(m.tipo) || 0) + m.monto);
  const tipos = [...porTipo].sort((a, b) => b[1] - a[1]);

  return `
    <p class="suave">${conAcumulado ? 'Disponible' : 'Resultado del ciclo'}</p>
    <div id="disponible" class="disponible num ${t.saldo < 0 ? 'negativo' : ''}">${plata(t.saldo)}</div>
    <div class="totales">
      <span class="suave">Ingresos <b class="num">${plata(t.ingresos)}</b></span>
      <span class="suave">Gastos <b class="num gasto">${plata(t.gastos)}</b></span>
    </div>
    <button class="principal" data-accion="nuevo" data-clase="gasto" data-mes="${esc(mes)}">Agregar gasto</button>
    <button class="secundario" style="margin-top:10px" data-accion="nuevo" data-clase="extra" data-mes="${esc(mes)}">Agregar ingreso</button>
    ${conAcumulado && fijosPendientes().length ? '<button class="secundario" style="margin-top:10px" data-ir="fijos">Repetir gastos fijos</button>' : ''}
    ${conAcumulado ? htmlAcumulado() : ''}
    ${t.gastos ? '<h2>Fijos y variables</h2>' + htmlBarra('Fijos', t.fijos, t.gastos) + htmlBarra('Variables', t.variables, t.gastos)
      + '<h2>Gastos por tipo</h2>' + tipos.map(([id, monto]) => htmlBarra(nombreTipo(id), monto, t.gastos, colorTipo(id))).join('') : ''}
    <h2>Movimientos</h2>
    <ul class="lista">${movs.map((m) => {
      const esGasto = m.clase === 'gasto';
      const titulo = esGasto ? nombreTipo(m.tipo) : m.clase === 'inicial' ? 'Ingreso inicial' : 'Ingreso extra';
      return `<li><button class="item" data-accion="editar" data-id="${esc(m.id)}">
        <span>${esGasto ? punto(m.tipo) : ''}${esc(titulo)}<small>${fechaCorta(m.fecha)}${m.fijo ? ' · Fijo' : ''}${m.nota ? ' · ' + esc(m.nota) : ''}</small></span>
        <span class="num ${esGasto ? 'gasto' : 'ingreso'}">${esGasto ? '−' : '+'}${plata(m.monto)}</span></button></li>`;
    }).join('')}</ul>`;
}

function vistaInicio() {
  const mes = mesActual();
  const actual = ciclo(mes), ultimo = ultimoCiclo();
  if (abierto(mes)) return `<h1>${nombreMes(mes)}</h1>
    <div class="ciclo"><span class="suave">Termina el ${fechaCorta(actual.fin)}</span>
      <button class="texto" data-accion="terminar-ciclo">Terminar ciclo</button></div>${htmlMes(mes, true)}`;
  const seguir = ultimo && actual.inicio <= sumarDias(ultimo.fin, 1);
  return `<h1>${nombreMes(mes)}</h1>
    <form id="form-inicial" class="panel" novalidate>
      <b>Empezá el ciclo con tu ingreso</b>
      <p class="suave">Cargalo para poder registrar gastos. Después lo podés corregir.</p>
      <label>Ingreso inicial <input id="i-monto" class="monto" inputmode="decimal" autocomplete="off" placeholder="0"></label>
      <p class="previa" data-previa="i-monto"></p>
      <p id="i-error" class="error" role="alert"></p>
      <button class="principal">Empezar el ciclo</button>
      ${seguir ? `<button type="button" class="texto" style="width:100%" data-accion="seguir-ciclo">Todavía no cobré: seguir con el ciclo anterior</button>` : ''}
    </form>${htmlAcumulado()}`;
}

function vistaFijos() {
  const mes = mesActual();
  const fijos = fijosPendientes();
  if (!fijos.length) return vistaInicio();
  const cargados = movsDe(mes).filter((m) => m.fijo);
  return `<h1>Repetir gastos fijos</h1>
    <p class="suave">Son los de ${nombreMes(fijos[0].mes)}. Desmarcá los que no van y ajustá los montos que cambiaron.</p>
    <form id="form-fijos" data-mes="${esc(mes)}" novalidate>
      <ul class="lista">${fijos.map((m) => {
        const ya = cargados.some((x) => x.tipo === m.tipo && x.nota === m.nota);
        const nombre = nombreTipo(m.tipo) + (m.nota ? ' · ' + m.nota : '');
        return `<li class="repetir" data-id="${esc(m.id)}">
          <label class="check"><input type="checkbox" ${ya ? '' : 'checked'}>
            <span>${punto(m.tipo)}${esc(nombre)}<small>${fechaCorta(mismoDia(m.fecha, ciclo(mes)))}${ya ? ' · Ya hay uno igual en este ciclo' : ''}</small></span></label>
          <input class="r-monto" inputmode="decimal" autocomplete="off" aria-label="Monto de ${esc(nombre)}" value="${montoEditable(m.monto)}"></li>`;
      }).join('')}</ul>
      <p id="r-error" class="error" role="alert"></p>
      <button class="principal">Agregar marcados</button>
      <div class="fila">
        <button type="button" class="texto" data-ir="inicio">Más tarde</button>
        <button type="button" class="texto peligro" data-accion="no-repetir">No repetir ninguno</button>
      </div>
    </form>`;
}

function vistaHistorial() {
  const meses = mesesCerrados();
  return `<h1>Historial</h1>` + (meses.length ? `<ul class="lista">${meses.map((m) => {
    const t = totales(m);
    return `<li><button class="item" data-accion="ver-mes" data-mes="${esc(m)}">
      <span><span class="mayus" style="display:block">${nombreMes(m)}</span><small class="num">Ingresos ${plata(t.ingresos)}</small><small class="num">Gastos ${plata(t.gastos)}</small></span>
      <b class="num ${t.saldo < 0 ? 'negativo' : ''}">${plata(t.saldo)}</b></button></li>`;
  }).join('')}</ul>` : '<p class="suave">Cuando termine este ciclo, lo vas a encontrar acá.</p>');
}

const vistaMes = (mes) => `<button class="texto" data-ir="historial">‹ Historial</button>
  <h1>${nombreMes(mes)}</h1><p class="aviso">Ciclo cerrado. Podés corregirlo si te faltó algo.</p>${htmlMes(mes, false)}`;

function vistaAjustes() {
  const actual = cicloActual();
  return `<h1>Ajustes</h1>
    <h2>Día de cobro</h2>
    <div class="panel item"><span>Día ${estado.diaCobro} de cada mes
      <small>El ciclo actual termina el ${fechaCorta(actual.fin)}</small></span>
      <button class="texto" data-accion="dia-cobro">Cambiar</button></div>
    <h2>Tipos de gasto</h2>
    <ul class="lista">${estado.tipos.filter((t) => !t.archivado).map((t) => `<li class="item">
      <span>${punto(t.id)}${esc(t.nombre)}</span><span style="white-space:nowrap">
      <button class="texto" data-accion="renombrar-tipo" data-id="${esc(t.id)}" aria-label="Renombrar ${esc(t.nombre)}">Renombrar</button>
      <button class="texto peligro" data-accion="borrar-tipo" data-id="${esc(t.id)}" aria-label="Borrar ${esc(t.nombre)}">Borrar</button></span></li>`).join('')}</ul>
    <button class="secundario" style="margin-top:10px" data-accion="nuevo-tipo">Agregar tipo</button>
    <h2>Backup</h2>
    <p class="suave">Tus datos están solo en este dispositivo. Si borrás la app, se pierden. Exportá cada tanto y guardá el archivo en iCloud Drive.</p>
    <p class="suave">Último backup: ${estado.ultimoBackup ? esc(estado.ultimoBackup.split('-').reverse().join('/')) : 'nunca'}</p>
    <button class="principal" data-accion="exportar">Exportar</button>
    <button class="secundario" style="margin-top:10px" data-accion="importar">Importar</button>
    <input id="archivo" type="file" accept=".json,application/json" hidden>`;
}

function pintar() {
  mesMostrado = mesActual();
  vista.innerHTML = ruta.nombre === 'historial' ? vistaHistorial()
    : ruta.nombre === 'mes' ? vistaMes(ruta.mes)
    : ruta.nombre === 'fijos' ? vistaFijos()
    : ruta.nombre === 'ajustes' ? vistaAjustes() : vistaInicio();
  const tab = { mes: 'historial', fijos: 'inicio' }[ruta.nombre] || ruta.nombre;
  document.querySelectorAll('#tabs button').forEach((b) =>
    b.dataset.ir === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
}
function ir(nombre, mes) { ruta = { nombre, mes }; pintar(); scrollTo(0, 0); }

// ---------- Formulario de movimientos ----------
function abrirForm(clase, mes, mov) {
  edicion = { id: mov ? mov.id : null, clase, mes };
  const esGasto = clase === 'gasto';
  $('#dlg-titulo').textContent = (mov ? 'Editar ' : 'Agregar ') + (esGasto ? 'gasto' : clase === 'inicial' ? 'ingreso inicial' : 'ingreso');
  const { inicio, fin } = ciclo(mes), esActual = mes === mesActual();
  $('#dlg-aviso').hidden = esActual;
  $('#f-monto').value = mov ? montoEditable(mov.monto) : '';
  $('#f-tipos').hidden = !esGasto;
  $('#f-chips').innerHTML = estado.tipos.filter((t) => !t.archivado || (mov && mov.tipo === t.id)).map((t) =>
    `<label><input type="radio" name="tipo" value="${esc(t.id)}" ${mov && mov.tipo === t.id ? 'checked' : ''}><span>${punto(t.id)}${esc(t.nombre)}</span></label>`).join('');
  $('#f-fijo-fila').hidden = !esGasto;
  $('#f-fijo').checked = !!(mov && mov.fijo);
  $('#f-fecha').min = inicio;
  $('#f-fecha').max = fin;
  $('#f-fecha').value = mov ? mov.fecha : esActual ? hoy() : fin;
  $('#f-nota-label').textContent = clase === 'extra' ? 'Descripción (opcional)' : 'Nota (opcional)';
  $('#f-nota').value = mov ? mov.nota : '';
  $('#f-error').textContent = '';
  $('#f-borrar').hidden = !mov || clase === 'inicial'; // sin ingreso inicial no hay ciclo
  previas();
  dlg.showModal();
  $('#f-monto').focus();
}

function previas() {
  document.querySelectorAll('[data-previa]').forEach((p) => {
    const c = leerMonto(document.getElementById(p.dataset.previa).value);
    p.textContent = c ? plata(c) : '';
  });
}

const ERROR_MONTO = 'Ingresá un monto mayor a cero, por ejemplo 10.000,50.';

async function enviarMov() {
  const { id, clase, mes } = edicion;
  const error = (t) => { $('#f-error').textContent = t; };
  const monto = leerMonto($('#f-monto').value);
  const fecha = $('#f-fecha').value;
  const tipo = document.querySelector('[name=tipo]:checked');
  if (!monto) return error(ERROR_MONTO);
  if (clase === 'gasto' && !tipo) return error('Elegí un tipo de gasto.');
  const { inicio, fin } = ciclo(mes);
  if (!(fecha >= inicio && fecha <= fin)) return error(`La fecha tiene que estar entre el ${fechaCorta(inicio)} y el ${fechaCorta(fin)}.`);

  const previo = estado.movimientos.find((m) => m.id === id);
  const mov = {
    id: id || nuevoId(), mes, clase, monto, fecha,
    tipo: clase === 'gasto' ? tipo.value : null,
    fijo: clase === 'gasto' && $('#f-fijo').checked,
    nota: $('#f-nota').value.trim(),
    creado: previo ? previo.creado : Date.now(),
  };
  const movimientos = previo ? estado.movimientos.map((m) => (m.id === id ? mov : m)) : [...estado.movimientos, mov];
  if (await guardar({ ...estado, movimientos })) dlg.close();
}

async function enviarInicial() {
  const monto = leerMonto($('#i-monto').value);
  if (!monto) { $('#i-error').textContent = ERROR_MONTO; return; }
  const nuevo = cicloActual(), mes = nuevo.id;
  if (mes !== mesMostrado || abierto(mes)) return pintar();
  const listo = await guardar({ ...estado, ciclos: [...estado.ciclos, nuevo], movimientos: [...estado.movimientos,
    { id: nuevoId(), mes, clase: 'inicial', monto, fecha: hoy(), tipo: null, fijo: false, nota: '', creado: Date.now() }] });
  if (listo && fijosPendientes().length) ir('fijos');
}

async function enviarFijos(form) {
  const mes = form.dataset.mes;
  if (mes !== mesActual()) return ir('inicio');
  const nuevos = [];
  for (const li of form.querySelectorAll('.repetir')) {
    if (!li.querySelector('[type=checkbox]').checked) continue;
    const campo = li.querySelector('.r-monto');
    const monto = leerMonto(campo.value);
    if (!monto) { $('#r-error').textContent = ERROR_MONTO; campo.focus(); return; }
    const m = estado.movimientos.find((x) => x.id === li.dataset.id);
    nuevos.push({ ...m, id: nuevoId(), mes, monto, fecha: mismoDia(m.fecha, ciclo(mes)), creado: Date.now() });
  }
  if (!nuevos.length) { $('#r-error').textContent = 'Marcá al menos un gasto, o tocá "No repetir ninguno".'; return; }
  if (await guardar({ ...estado, movimientos: [...estado.movimientos, ...nuevos], fijosRevisados: mes })) ir('inicio');
}

// ---------- Tipos ----------
const pedirNombre = (titulo, actual, id) => abrirModal({
  titulo, boton: 'Guardar', valor: actual,
  validar: (nombre) => (!nombre ? 'Escribí un nombre.'
    : estado.tipos.some((t) => t.id !== id && !t.archivado && t.nombre.toLowerCase() === nombre.toLowerCase())
      ? 'Ya existe un tipo con ese nombre.' : ''),
});

// ---------- Backup ----------
function descargar(archivo) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(archivo);
  a.download = archivo.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// En el celular abre el menú de compartir; en la PC, o si el navegador lo rechaza, descarga el archivo.
async function exportar() {
  const nombre = `gastos-${hoy()}.json`;
  const nuevo = { ...estado, ultimoBackup: hoy() };
  const archivo = new File([JSON.stringify(nuevo, null, 2)], nombre, { type: 'application/json' });
  const esTactil = matchMedia('(pointer: coarse)').matches;
  if (esTactil && navigator.canShare && navigator.canShare({ files: [archivo] })) {
    try { await navigator.share({ files: [archivo] }); }
    catch (e) {
      if (e.name === 'AbortError') return; // cerró el menú sin guardar
      descargar(archivo);
    }
  } else descargar(archivo);
  await guardar(nuevo);
}

// Reconstruye el backup campo por campo; lanza un error si algo no cierra.
function validarBackup(original) {
  const d = migrar(original);
  const exigir = (c) => { if (!c) throw new Error('formato'); };
  const unicos = (l) => new Set(l).size === l.length;
  exigir(d && d.version === 2 && Array.isArray(d.ciclos) && Array.isArray(d.tipos) && Array.isArray(d.movimientos));
  const tipos = d.tipos.map((t) => {
    exigir(t && typeof t.id === 'string' && typeof t.nombre === 'string');
    return { id: t.id, nombre: t.nombre, archivado: !!t.archivado, color: t.color };
  });
  const fechaReal = (f) => /^\d{4}-\d\d-\d\d$/.test(f) && sumarDias(f, 0) === f;
  exigir(Number.isInteger(d.diaCobro) && d.diaCobro >= 1 && d.diaCobro <= 31);
  const ciclos = d.ciclos.map((c, i) => {
    exigir(c && typeof c.id === 'string' && fechaReal(c.inicio) && fechaReal(c.fin) && c.inicio <= c.fin);
    exigir(i === 0 || c.inicio >= d.ciclos[i - 1].fin);
    return { id: c.id, inicio: c.inicio, fin: c.fin, cerrado: !!c.cerrado };
  });
  const porId = new Map(ciclos.map((c) => [c.id, c]));
  exigir(porId.size === ciclos.length);
  const ids = new Set(tipos.map((t) => t.id));
  const movimientos = d.movimientos.map((m) => {
    exigir(m && typeof m.id === 'string' && CLASES.includes(m.clase));
    exigir(Number.isSafeInteger(m.monto) && m.monto > 0 && m.monto <= MAX_CENTAVOS);
    const c = porId.get(m.mes);
    exigir(c && fechaReal(m.fecha) && m.fecha >= c.inicio && m.fecha <= c.fin);
    exigir(m.clase !== 'gasto' || ids.has(m.tipo));
    return { id: m.id, mes: m.mes, clase: m.clase, monto: m.monto, fecha: m.fecha,
      tipo: m.clase === 'gasto' ? m.tipo : null, fijo: m.clase === 'gasto' && m.fijo === true, nota: String(m.nota || ''), creado: Number(m.creado) || 0 };
  });
  exigir(unicos(d.tipos.map((t) => t.id)) && unicos(movimientos.map((m) => m.id)));
  const iniciales = movimientos.filter((m) => m.clase === 'inicial').map((m) => m.mes);
  exigir(unicos(iniciales) && iniciales.length === ciclos.length); // un ingreso inicial por ciclo
  const ultimoBackup = /^\d{4}-\d\d-\d\d$/.test(d.ultimoBackup) ? d.ultimoBackup : null;
  const fijosRevisados = porId.has(d.fijosRevisados) ? d.fijosRevisados : null;
  return conColores({ version: 2, ultimoBackup, tipos, movimientos, fijosRevisados, diaCobro: d.diaCobro, ciclos });
}

async function importar(archivo) {
  let nuevo;
  try { nuevo = validarBackup(JSON.parse(await archivo.text())); }
  catch { await avisar('Backup no válido', 'Ese archivo no es un backup de esta app. No se cambió nada.'); return; }
  if (!await abrirModal({ titulo: '¿Reemplazar tus datos?', boton: 'Reemplazar', destructivo: true,
    texto: `Movimientos en el backup: ${nuevo.movimientos.length}. Va a reemplazar todo lo que hay ahora en la app.` })) return;
  if (await guardar(nuevo)) await avisar('Backup importado', 'Ya podés ver tus datos.');
}

// ---------- Eventos ----------
const acciones = {
  nuevo: (d) => { if (abierto(d.mes)) abrirForm(d.clase, d.mes); },
  editar: (d) => { const m = estado.movimientos.find((x) => x.id === d.id); abrirForm(m.clase, m.mes, m); },
  cancelar: () => dlg.close(),
  'borrar-mov': async () => {
    const { id } = edicion;
    if (!await abrirModal({ titulo: '¿Borrar este movimiento?', texto: 'No se puede deshacer.', boton: 'Borrar', destructivo: true })) return;
    if (await guardar({ ...estado, movimientos: estado.movimientos.filter((m) => m.id !== id) })) dlg.close();
  },
  'no-repetir': async () => { if (await guardar({ ...estado, fijosRevisados: mesActual() })) ir('inicio'); },
  'ver-mes': (d) => ir('mes', d.mes),
  'terminar-ciclo': async () => {
    const { id, inicio } = cicloActual(), fin = hoy();
    if (inicio === fin) return avisar('Todavía no se puede terminar', 'Este ciclo empezó hoy.');
    if (!await abrirModal({ titulo: '¿Terminar este ciclo hoy?', boton: 'Terminar',
      texto: `Pasa al historial y empieza uno nuevo, que te va a pedir tu ingreso.${avisoPosteriores(id, fin)}` })) return;
    if (await guardar(conCiclo(estado, id, { fin, cerrado: true }))) ir('inicio');
  },
  // Reabre el último ciclo hasta el próximo cobro: si se terminó por error o el cobro se atrasó.
  'seguir-ciclo': async () => {
    const { id, inicio } = ultimoCiclo();
    if (await guardar(conCiclo(estado, id, { fin: finDe(inicio, hoy()), cerrado: false }))) {
      await avisar('Seguís con el ciclo anterior', 'Cuando cobres, tocá "Terminar ciclo" para empezar el nuevo.');
    }
  },
  'dia-cobro': async () => {
    const texto = await abrirModal({ titulo: '¿Qué día del mes cobrás?', boton: 'Guardar', numerico: true, valor: String(estado.diaCobro),
      texto: 'Cada ciclo empieza ese día. Si un mes no lo tiene, empieza el último.',
      validar: (v) => (/^\d{1,2}$/.test(v) && v >= 1 && v <= 31 ? '' : 'Ingresá un número del 1 al 31.') });
    const dia = Number(texto);
    if (!texto || dia === estado.diaCobro) return;
    const actual = cicloActual();
    let nuevo = { ...estado, diaCobro: dia }, aviso = '';
    if (abierto(actual.id)) {
      const fin = finDe(actual.inicio, hoy(), dia);
      aviso = avisoPosteriores(actual.id, fin);
      nuevo = conCiclo(nuevo, actual.id, { fin });
    }
    if (!await guardar(nuevo)) return;
    const { fin } = cicloActual();
    await avisar('Día de cobro actualizado', `El ciclo actual termina el ${fechaCorta(fin)} y el siguiente empieza el ${fechaCorta(sumarDias(fin, 1))}.${aviso}`);
  },
  'nuevo-tipo': async () => {
    const nombre = await pedirNombre('Nuevo tipo de gasto', '');
    if (nombre) guardar({ ...estado, tipos: [...estado.tipos, { id: nuevoId(), nombre, archivado: false, color: colorLibre(estado.tipos, true) }] });
  },
  'renombrar-tipo': async (d) => {
    const nombre = await pedirNombre('Renombrar tipo', estado.tipos.find((t) => t.id === d.id).nombre, d.id);
    if (nombre) guardar({ ...estado, tipos: estado.tipos.map((t) => (t.id === d.id ? { ...t, nombre } : t)) });
  },
  'borrar-tipo': async (d) => {
    if (estado.tipos.filter((t) => !t.archivado).length === 1) return avisar('No se puede borrar', 'Tiene que quedar al menos un tipo.');
    const usado = estado.movimientos.some((m) => m.tipo === d.id);
    if (!await abrirModal({ titulo: `¿Borrar "${nombreTipo(d.id)}"?`, boton: 'Borrar', destructivo: true,
      texto: usado ? 'Los gastos ya cargados conservan este tipo, pero no vas a poder elegirlo en gastos nuevos.' : 'Ningún gasto lo está usando.' })) return;
    guardar({ ...estado, tipos: usado
      ? estado.tipos.map((t) => (t.id === d.id ? { ...t, archivado: true } : t))
      : estado.tipos.filter((t) => t.id !== d.id) });
  },
  exportar,
  importar: () => $('#archivo').click(),
};

document.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !estado) return;
  if (b.dataset.ir) ir(b.dataset.ir);
  else if (b.dataset.accion) acciones[b.dataset.accion](b.dataset);
});
document.addEventListener('input', previas);
document.addEventListener('change', (e) => {
  if (e.target.id !== 'archivo' || !e.target.files[0]) return;
  const archivo = e.target.files[0];
  importar(archivo);
  e.target.value = '';
});
let enviando = false; // evita duplicar con un doble toque
document.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (enviando) return;
  enviando = true;
  try { await (e.target.id === 'form-mov' ? enviarMov() : e.target.id === 'form-fijos' ? enviarFijos(e.target) : enviarInicial()); } finally { enviando = false; }
});
// Si la app quedó abierta y terminó el ciclo, pasa sola al nuevo.
const revisarMes = () => { if (estado && !document.hidden && mesActual() !== mesMostrado) pintar(); };
document.addEventListener('visibilitychange', revisarMes);
setInterval(revisarMes, 60000);

// ---------- Arranque ----------
(async () => {
  try {
    const guardado = await leerEstado();
    if (guardado && guardado.version === 1) await escribir('copia-version-1', guardado); // por si la conversión falla
    estado = conColores(migrar(guardado || estadoInicial()));
  }
  catch (e) { vista.textContent = 'No se pudieron abrir los datos: ' + (e && e.message); return; }
  // Se guarda ya para que los tipos por defecto queden con ids estables.
  await guardar(estado);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
})();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.error);
