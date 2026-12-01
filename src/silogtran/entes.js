// "Entes" of a plate: the vehicle, its trailer and its three third parties (conductor, propietario, poseedor) — everything that must be ACTIVE
// to dispatch. The vehicle sheet (`Maestros.Vehiculo.Home_111`) carries the ids and names; each ente's state comes from its own activation
// module (grid column `estado`). Any combination of persons is possible (the same person can hold several roles): the report always lists the
// three roles separately with name and state, but each distinct person is looked up (and, later, activated) ONCE, by id.
import * as cheerio from 'cheerio';
import { cell, norm } from './text.js';
import { fetchVehicleSheet } from './placa.js';
import { searchVehicleItems, searchTrailerItems } from './activar.js';
import { searchThirdPartyItems } from './terceros.js';
import { ApiError } from '../http/errors.js';

const P = 'ctl0$MainModule$';
const ROLES = { conductor: 'tercero_codigo_conductor', propietario: 'tercero_codigo_propietario', poseedor: 'tercero_codigo_poseedor', trailer: 'trailer_codigo' };

// Pure: { conductor, propietario, poseedor, trailer } each { id, nombre } or null (empty field). Names are the text of the control; ids its `$IDHidden`.
export function parseVehicleEntities(html) {
  const $ = cheerio.load(String(html));
  const read = (base) => {
    const id = cell($(`[name="${P}${base}$IDHidden"]`).attr('value'));
    const nombre = cell($(`[name="${P}${base}"]`).attr('value'));
    return id || nombre ? { id: id || null, nombre } : null;
  };
  return Object.fromEntries(Object.entries(ROLES).map(([role, base]) => [role, read(base)]));
}

const estadoOf = (rows, id) => {
  const r = id ? rows.find((x) => String(x.item) === String(id)) : null;
  return r ? String(r.estado).toUpperCase() || null : null;
};

// Read-only review of everything a dispatch needs. Runs inside client.enqueue().
// Returns { placa, vehiculo:{estado}, entes:{conductor,propietario,poseedor,trailer}, listoParaDespachar, inactivos[] }.
// The trailer (if any) is looked up in its own module by its plate; a failed lookup leaves its state null (never assumed active).
export async function reviewVehicle(client, placa, deps = { fetchVehicleSheet, searchVehicleItems, searchTrailerItems, searchThirdPartyItems }) {
  const plate = String(placa ?? '').trim().toUpperCase();
  const sheet = await deps.fetchVehicleSheet(client, plate);
  if (!sheet) throw new ApiError('PLATE_NOT_FOUND', `No encontré la placa ${plate} en Silogtran.`, { status: 404 });
  const ents = parseVehicleEntities(sheet.text);
  const { rows } = await deps.searchVehicleItems(client, plate);
  const vrow = rows.find((r) => norm(r.placa) === norm(plate));
  const vehiculo = { placa: plate, estado: vrow ? String(vrow.estado).toUpperCase() : null };

  const states = new Map(); // one lookup per DISTINCT person
  for (const role of ['conductor', 'propietario', 'poseedor']) {
    const e = ents[role];
    if (!e?.id || states.has(e.id)) continue;
    try {
      const { rows: trows } = await deps.searchThirdPartyItems(client, { id: e.id, documento: e.nombre });
      states.set(e.id, estadoOf(trows, e.id));
    } catch (err) {
      console.error('[entes] third party lookup failed:', err?.code || err?.name || 'error');
      states.set(e.id, null);
    }
  }
  const entes = {};
  for (const role of ['conductor', 'propietario', 'poseedor']) {
    const e = ents[role];
    entes[role] = e ? { id: e.id, nombre: e.nombre, estado: e.id ? (states.get(e.id) ?? null) : null } : null;
  }
  entes.trailer = null;
  if (ents.trailer) {
    let estado = null;
    try {
      const { rows: trows } = await deps.searchTrailerItems(client, ents.trailer.nombre);
      const tr = trows.find((r) => norm(r.placa) === norm(ents.trailer.nombre));
      estado = tr ? String(tr.estado).toUpperCase() || null : null;
    } catch (err) {
      console.error('[entes] trailer lookup failed:', err?.code || err?.name || 'error');
    }
    entes.trailer = { id: ents.trailer.id, nombre: ents.trailer.nombre, estado };
  }

  const inactivos = [];
  if (vehiculo.estado !== 'ACTIVO') inactivos.push({ ente: 'placa', nombre: plate, estado: vehiculo.estado });
  for (const role of ['conductor', 'propietario', 'poseedor']) {
    const e = entes[role];
    if (e && e.estado !== 'ACTIVO') inactivos.push({ ente: role, nombre: e.nombre, estado: e.estado });
  }
  if (entes.trailer && entes.trailer.estado !== 'ACTIVO') inactivos.push({ ente: 'trailer', nombre: entes.trailer.nombre, estado: entes.trailer.estado });
  const sinDato = ['conductor', 'propietario', 'poseedor'].filter((r) => !entes[r]);
  return { placa: plate, vehiculo, entes, inactivos, sinDato, listoParaDespachar: inactivos.length === 0 && sinDato.length === 0 };
}

// ---------- text for the person (Spanish) ----------
const mark = (estado) => ({ ACTIVO: '✅', INACTIVO: '⛔', ANULADO: '🚫' }[estado] ?? '❔');
const label = (estado) => estado ?? 'no pude verificarlo';

export function reviewText(r) {
  const lines = [`Placa ${r.placa}: ${mark(r.vehiculo.estado)} ${label(r.vehiculo.estado)}`];
  if (r.entes.trailer) lines.push(`Trailer ${r.entes.trailer.nombre}: ${mark(r.entes.trailer.estado)} ${label(r.entes.trailer.estado)}`);
  else lines.push('Trailer: no tiene');
  for (const [role, name] of [['conductor', 'Conductor'], ['propietario', 'Propietario'], ['poseedor', 'Poseedor']]) {
    const e = r.entes[role];
    lines.push(e ? `${name} ${e.nombre}: ${mark(e.estado)} ${label(e.estado)}` : `${name}: ❔ la ficha no lo trae`);
  }
  lines.push(r.listoParaDespachar
    ? '→ Todo activo: la placa está lista para despachar.'
    : `→ Todavía NO se puede despachar. Falta activar: ${[...new Set(r.inactivos.map((i) => i.ente))].join(', ') || 'revisar datos faltantes'}.`);
  const missing = [...new Set(r.inactivos.map((i) => i.ente))];
  // Tells the assistant exactly how to activate what is missing (terceros included: they are activated through activar_vehiculo, by role).
  if (missing.length) lines.push(`(Para activar lo que falta usa activar_vehiculo con placa ${r.placa} y entes ${JSON.stringify(missing)}, o ["todos"]. Los terceros —conductor, propietario, poseedor— se activan así, por su rol; no hace falta su documento.)`);
  return lines.join('\n');
}

const OUTCOME = { ACTIVADO: ['✅', 'quedó activado'], YA_ACTIVO: ['➖', 'ya estaba activo'], RECHAZADO: ['❌', 'no se activó'], ERROR: ['⚠️', 'no pude activarlo'], PENDIENTE: ['⏳', 'quedó pendiente (tiempo agotado); vuelve a pedirlo'] };
export function activationText(placa, results, notes = []) {
  const lines = [`Resultado para la placa ${placa}:`];
  for (const x of results) {
    const [icon, text] = OUTCOME[x.resultado] ?? ['❔', x.resultado];
    lines.push(`${icon} ${x.etiqueta}${x.nombre ? ` ${x.nombre}` : ''}: ${text}${x.detalle ? ` — ${x.detalle}` : ''}`);
  }
  lines.push(...notes);
  return lines.join('\n');
}

// ---------- activation of the chosen entes ----------
export const ACTIVABLE_ENTES = ['placa', 'trailer', 'conductor', 'propietario', 'poseedor'];
const KNOWN_REFUSALS = ['ACTIVATE_NOT_ALLOWED', 'VEHICLE_ANNULLED', 'TRAILER_NOT_FOUND', 'THIRD_PARTY_ANNULLED', 'PLATE_NOT_FOUND', 'THIRD_PARTY_NOT_FOUND', 'AMBIGUOUS_OPTION', 'ROW_STATE_UNKNOWN', 'ACTIVATE_NOT_APPLIED', 'ACTIVATE_CHECKBOX_MISSING'];

// Validates the person's choice (array of entes or 'todos') BEFORE touching Silogtran; throws with guidance when it is missing or invalid.
export function chosenEntes(entes) {
  const list = Array.isArray(entes) ? entes : [];
  const chosen = new Set(list.includes('todos') ? ACTIVABLE_ENTES : list);
  for (const e of chosen) if (!ACTIVABLE_ENTES.includes(e)) throw new ApiError('INVALID_PARAMETER', `Ente no válido: ${String(e).slice(0, 20)}. NO se activó nada. Usa solo: ${ACTIVABLE_ENTES.join(', ')} o todos.`, { status: 400 });
  if (!chosen.size) throw new ApiError('INVALID_PARAMETER', 'Falta elegir qué activar. NO se activó nada. Llama primero a revisar_vehiculo, muéstrale a la persona el estado de cada ente (placa, trailer, conductor, propietario, poseedor), pregúntale cuáles quiere activar (solo la placa, algunos entes o todos) y, con su respuesta, vuelve a llamar a activar_vehiculo con el campo entes.', { status: 400 });
  return chosen;
}

// Activates the chosen entes of a plate. ORDER: terceros (each distinct person ONCE) -> trailer -> plate. Each step is independent (a refusal does not stop the others) but a time budget protects Vercel's 60 s: what does not fit is PENDIENTE.
// `deps`: { review, activateThirdParty, activateTrailer, activateVehicle }. Returns { results[], notes[], review }.
export async function activateEntities(client, placa, entes, deps, { budgetMs = 40_000, now = Date.now } = {}) {
  const t0 = now();
  const chosen = chosenEntes(entes);
  const review = await deps.review(client, placa);

  // distinct persons among the chosen third-party roles
  const persons = new Map(); // id -> { id, nombre, estado, roles[] }
  for (const role of ['conductor', 'propietario', 'poseedor']) {
    const e = review.entes[role];
    if (!chosen.has(role) || !e?.id) continue;
    const p = persons.get(e.id) ?? { id: e.id, nombre: e.nombre, estado: e.estado, roles: [] };
    p.roles.push(role);
    persons.set(e.id, p);
  }
  const results = [];
  const notes = [];
  const tooLate = () => now() - t0 > budgetMs;
  const run = async (etiqueta, nombre, fn, already) => {
    if (already) return results.push({ etiqueta, nombre, resultado: 'YA_ACTIVO' });
    if (tooLate()) return results.push({ etiqueta, nombre, resultado: 'PENDIENTE' });
    try {
      const out = await fn();
      results.push({ etiqueta, nombre, resultado: out.changed ? 'ACTIVADO' : 'YA_ACTIVO', ...(out.changed && out.verified === false ? { detalle: 'no pude verificarlo; revisa en Silogtran' } : {}) });
    } catch (e) {
      if (e instanceof ApiError && KNOWN_REFUSALS.includes(e.code)) results.push({ etiqueta, nombre, resultado: 'RECHAZADO', codigo: e.code, detalle: e.extra?.faltantes?.length ? `faltan: ${e.extra.faltantes.join(', ')}` : e.message, faltantes: e.extra?.faltantes });
      else { console.error('[entes] activation failed:', e?.code || e?.name || 'error'); results.push({ etiqueta, nombre, resultado: 'ERROR', codigo: e?.code ?? 'ERROR' }); }
    }
  };
  for (const p of persons.values()) {
    const etiqueta = p.roles.map((r) => r[0].toUpperCase() + r.slice(1)).join('/');
    await run(etiqueta, p.nombre, () => deps.activateThirdParty(client, { id: p.id, documento: p.nombre }), p.estado === 'ACTIVO');
    results[results.length - 1].ids = p.id;
    // a person activated for one role is active for ALL their roles on this plate
    const others = ['conductor', 'propietario', 'poseedor'].filter((r) => !p.roles.includes(r) && review.entes[r]?.id === p.id);
    if (others.length) notes.push(`${p.nombre} figura también como ${others.join(' y ')}: se activa una sola vez por persona.`);
  }
  if (chosen.has('trailer')) {
    const tr = review.entes.trailer;
    if (!tr) notes.push('Esta placa no tiene trailer.');
    else await run('Trailer', tr.nombre, () => deps.activateTrailer(client, tr.nombre), tr.estado === 'ACTIVO');
  }
  if (chosen.has('placa')) await run('Placa', placa, () => deps.activateVehicle(client, placa), review.vehiculo.estado === 'ACTIVO');
  return { results, notes, review };
}

// ---------- dispatch precheck: tell WHICH entes of the plate are inactive, before the slow preparation ----------
// Only a clear INACTIVO / ANULADO blocks. An unknown state (lookup failed, another label, no data) NEVER blocks: the normal preparation decides.
const BLOCKING_STATES = new Set(['INACTIVO', 'ANULADO']);
const ROLE_NAME = { placa: 'Placa', trailer: 'Tráiler', conductor: 'Conductor', propietario: 'Propietario', poseedor: 'Poseedor' };

// From a reviewVehicle() result to [{ roles:['propietario','poseedor'], nombre, estado }]. The same person holding several roles is ONE line.
export function blockingEntes(r) {
  const out = [];
  if (BLOCKING_STATES.has(r.vehiculo?.estado)) out.push({ roles: ['placa'], nombre: r.placa, estado: r.vehiculo.estado });
  if (r.entes?.trailer && BLOCKING_STATES.has(r.entes.trailer.estado)) out.push({ roles: ['trailer'], nombre: r.entes.trailer.nombre, estado: r.entes.trailer.estado });
  const people = new Map();
  for (const role of ['conductor', 'propietario', 'poseedor']) {
    const e = r.entes?.[role];
    if (!e || !BLOCKING_STATES.has(e.estado)) continue;
    const key = e.id ? `id:${e.id}` : `${role}:${e.nombre}`;
    if (!people.has(key)) people.set(key, { roles: [], nombre: e.nombre, estado: e.estado });
    people.get(key).roles.push(role);
  }
  return [...out, ...people.values()];
}

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f*_~`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const rolesLabel = (roles) => roles.map((x, i) => (i ? ROLE_NAME[x].toLowerCase() : ROLE_NAME[x])).join(' y ');

// Text for the person (WhatsApp and MCP). `how` = what to tell them to do about it.
export function inactiveEntesText(placa, groups, how = null) {
  const plate = String(placa ?? '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
  const lines = groups.map((g) => `• ${rolesLabel(g.roles)}${g.roles[0] === 'placa' ? ` ${plate}` : ` ${clip(g.nombre, 60)}`}: ${g.estado}`);
  const todo = how ?? `Pide que ${groups.length === 1 ? 'lo activen' : 'los activen'} (por el conector de activaciones o con quien tenga ese permiso) y vuelve a enviarme el despacho.`;
  return [`⛔ No puedo despachar con la placa ${plate} todavía: hay ${groups.length === 1 ? 'un ente inactivo' : `${groups.length} entes inactivos`}.`, ...lines, todo].join('\n');
}

// One-line version for a batch row (it shares the summary with the other rows).
export const inactiveEntesShort = (placa, groups) => `la placa ${String(placa ?? '').replace(/[^A-Z0-9]/gi, '').toUpperCase()} no se puede despachar, está inactivo: ${groups.map((g) => `${rolesLabel(g.roles).toLowerCase()}${g.roles[0] === 'placa' ? '' : ` ${clip(g.nombre, 40)}`} (${g.estado})`).join(', ')}. Pide que lo activen y envíala de nuevo.`;

// Read-only look at the entes of a plate that the quick check already found (plateState 'ok' | 'inactive'). Runs inside client.enqueue().
// The vehicle's own state is the one the quick check just read (no second lookup). Returns the blocking groups ([] = nothing to report)
// or null when the review could not be done: the caller then continues exactly as before.
export async function precheckEntes(client, placa, plateState, deps) {
  try {
    const plate = String(placa ?? '').trim().toUpperCase();
    const vehicleRow = async () => ({ rows: [{ placa: plate, estado: plateState === 'inactive' ? 'INACTIVO' : 'ACTIVO' }] });
    const review = await reviewVehicle(client, plate, deps ? { ...deps, searchVehicleItems: vehicleRow } : { fetchVehicleSheet, searchVehicleItems: vehicleRow, searchTrailerItems, searchThirdPartyItems });
    return blockingEntes(review);
  } catch (e) {
    console.error('[entes] precheck skipped:', e?.code || e?.name || 'error');
    return null;
  }
}
