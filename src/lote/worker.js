// M7.2: batch preparation queue. ONE row per invocation (Vercel Hobby kills a function at 60 s and a preparation takes 12-19 s), always in
// series (they share the person's Silogtran session lock: «Quitar Todos» of one row would wipe the pending of another). Each invocation
// prepares its row WITHOUT saving anything, then asks /api/internal/lote (a fresh invocation, signed token) for the next one; after the last
// row it sends ONE summary to the person. A bad row never stops the others.
import { signToken } from '../token.js';
import { ApiError } from '../http/errors.js';
import * as lotes from '../store/lotes.js';
import { createPending } from '../store/ia.js';
import { prepareDispatch } from '../dispatch/service.js';
import { sendText, sendButtons } from '../whatsapp/api.js';
import { FIXED_REPLIES } from '../ai/tools.js';
import { chooseBatchAdvance } from './advance.js';
import { inactiveEntesShort } from '../silogtran/entes.js';
import { loteSummaryText } from './summary.js';

export const MAX_BUSY_ATTEMPTS = 3; // a row that finds the session busy (the person is doing something else) is retried a few times

const baseUrl = () => process.env.PUBLIC_BASE_URL || 'https://auto-despachos-silogtran.vercel.app';

// Asks for the preparation of row `n` in a fresh invocation. Returns true when the request was accepted (never throws).
// A new function instance can take several seconds to start (cold start of a big bundle), so the request gets 3 tries of 10 s. Retrying is
// safe even if an earlier try was accepted but timed out: the row is claimed atomically, a duplicate invocation just skips it.
export async function kickLoteStep(loteId, n, { attempts = 3, timeoutMs = 10_000, gapMs = 1_000, kind = 'prepare' } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const t = signToken(kind === 'confirm' ? { l: loteId, n, k: 'confirm' } : { l: loteId, n }, 300, 'lote-step');
      const res = await fetch(`${baseUrl()}/api/internal/lote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ t }), signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return true;
      console.error('[lote] kick failed:', res.status, `(try ${attempt})`);
    } catch (e) {
      console.error('[lote] kick failed:', e?.code || e?.name || 'error', `(try ${attempt})`);
    }
    if (attempt < attempts) await new Promise((r) => setTimeout(r, gapMs));
  }
  return false;
}

// M7.3: the same hand-over for the confirmation queue (the token carries k:'confirm' so the route runs the right queue).
export const kickLoteConfirm = (loteId, n, o = {}) => kickLoteStep(loteId, n, { ...o, kind: 'confirm' });

export const realDeps = {
  store: lotes,
  prepareDispatch,
  createPending,
  kick: kickLoteStep,
  send: sendText,
  sendButtons,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

// Short, plain reason for a rejected row (the generic Silogtran messages are long: the summary must stay readable).
function rejection(e, item) {
  const code = e?.code || 'INTERNAL_ERROR';
  if (code === 'VEHICLE_NOT_ACTIVE') {
    const placa = String(item?.input?.placa ?? '').replace(/[^A-Z0-9]/gi, '');
    return { code, text: `la placa ${placa} no apareció en Vehículos Activos: está inactiva (o su conductor, poseedor, propietario o remolque) o su afiliado (interno/externo) no corresponde al de la solicitud.` };
  }
  if (Object.hasOwn(FIXED_REPLIES, code)) return { code, text: FIXED_REPLIES[code] };
  if (e instanceof ApiError) return { code, text: String(e.message || 'no se pudo preparar.').slice(0, 300) };
  return { code: 'INTERNAL_ERROR', text: 'ocurrió un error inesperado al prepararla; envíala de nuevo.' };
}

// api/internal/* may run up to 300 s (vercel.json; verified on Hobby with a 75 s run on 2026-11-30). A row takes 12-26 s, so one invocation
// normally prepares the whole batch. Why not one row per invocation: Vercel answers 508 (Loop Detected) to the 5th chained internal call
// (webhook -> row 1 -> row 2 -> row 3 -> row 4 -> row 5 failed in production, 2026-11-30), so hops must stay few.
export const MAX_INVOCATION_MS = 270_000; // margin under the 300 s limit
export const ROW_RESERVE_MS = 45_000; // a row is only started if it can still finish inside the invocation

// Prepares ONE row (claim, prepare, decide the advance, save the pending, finish the item).
// Returns 'skipped' (someone else took it), 'busy' (the person's Silogtran session is busy: row released to retry) or 'done'.
async function prepareRow(loteId, n, lote, d) {
  const item = await d.store.claimItem(loteId, n);
  if (!item) return 'skipped';
  const t0 = d.now();
  let patch;
  try {
    const r = await d.prepareDispatch(lote.user_id, item.numero, item.input, { precheckPlate: true });
    if (r.plate === 'missing') patch = { status: 'REJECTED', error_code: 'PLATE_NOT_FOUND', error_text: `no encontré la placa ${String(item.input.placa).replace(/[^A-Z0-9]/gi, '')} en Silogtran; revisa cómo está escrita.` };
    else if (r.plate === 'inactive') patch = { status: 'REJECTED', error_code: 'PLATE_INACTIVE', error_text: `la placa ${String(item.input.placa).replace(/[^A-Z0-9]/gi, '')} está INACTIVA en Silogtran; pide que la activen.` };
    else if (r.plate === 'entes') patch = { status: 'REJECTED', error_code: 'ENTES_INACTIVE', error_text: inactiveEntesShort(r.placa ?? item.input.placa, r.inactivos ?? []) };
    else {
      const choice = chooseBatchAdvance(r.resumen, item.input);
      if (!choice.ok) patch = { status: 'REJECTED', error_code: choice.code, error_text: choice.text };
      else if ((await d.store.getLote(loteId))?.status !== 'PREPARING') patch = { status: 'CANCELLED' }; // cancelled while this row was being prepared
      else {
        const resumen = r.resumen;
        resumen.lote = { id: loteId, n };
        if (choice.eleccion) resumen.eleccion = choice.eleccion; // external: beneficiary + amount, exactly as the single flow stores them
        else resumen.loteAnticipo = choice.interno; // internal: 'cero' | 'total'
        const pendienteId = await d.createPending(lote.user_id, { numero: item.numero, token: r.token, resumen, anticipo: resumen.anticipoSugerido }, { loteId });
        patch = { status: 'READY', pendiente_id: pendienteId };
      }
    }
  } catch (e) {
    if (e?.code === 'USER_BUSY' && item.attempts < MAX_BUSY_ATTEMPTS) {
      await d.store.releaseItem(loteId, n); // the same row is tried again in a moment
      return 'busy';
    }
    const j = rejection(e, item);
    console.error('[lote] row failed:', j.code);
    patch = { status: 'REJECTED', error_code: j.code, error_text: j.text };
  }
  await d.store.finishItem(loteId, n, { ...patch, ms: d.now() - t0 });
  return 'done';
}

// Prepares row `n` and then the following ones, in series, while this invocation has time for one more; only when the time budget is
// spent does it hand the rest to a fresh invocation. After the last row it sends the ONE summary. Idempotent: a taken row is skipped.
export async function runLoteStep({ l: loteId, n }, d = realDeps) {
  const started = d.now();
  const lote = await d.store.getLote(loteId);
  if (!lote || lote.status !== 'PREPARING') return; // cancelled, superseded or already finished
  let row = n;
  for (;;) {
    const outcome = await prepareRow(loteId, row, lote, d);
    if (outcome === 'skipped') return;
    let nextN = row; // busy: the same row again
    if (outcome === 'done') {
      const next = await d.store.nextPendingItem(loteId);
      if (!next) break;
      nextN = next.n;
    } else await d.sleep(5_000);
    const cur = await d.store.getLote(loteId);
    if (!cur || cur.status !== 'PREPARING') break; // cancelled meanwhile: finishLote cleans up
    if (d.now() - started + ROW_RESERVE_MS <= MAX_INVOCATION_MS) { row = nextN; continue; }
    if (await d.kick(loteId, nextN)) return;
    await d.store.rejectPendingItems(loteId, 'KICK_FAILED', 'no alcancé a prepararla; envíala de nuevo.');
    break;
  }
  await finishLote(loteId, lote, d);
}

async function sendWithButtons(d, phone, text, buttons) {
  if (!buttons.length) return d.send(phone, text);
  try {
    if (text.length <= 1000) await d.sendButtons(phone, text, buttons);
    else { await d.send(phone, text); await d.sendButtons(phone, buttons.length > 1 ? 'Si todo está bien, confirma el lote; si no, cancélalo.' : 'Puedes cancelar el lote si algo no está bien.', buttons); }
  } catch {
    await d.send(phone, text);
  }
}

async function finishLote(loteId, lote, d) {
  const cur = await d.store.getLote(loteId);
  if (!cur || cur.status !== 'PREPARING') { await d.store.cancelLotePendings?.(loteId); return; } // cancelled meanwhile: nothing stays usable
  await d.store.setLoteStatus(loteId, 'READY', 'PREPARING');
  const items = await d.store.listItems(loteId);
  const ready = items.filter((i) => i.status === 'READY');
  const rows = await d.store.getPendingsByIds(ready.map((i) => i.pendiente_id).filter(Boolean));
  const pendings = new Map(rows.map((p) => [p.id, p.resumen]));
  const text = loteSummaryText(items, pendings);
  await sendWithButtons(d, lote.phone, text, ready.length ? [{ id: `lconf:${loteId}`, title: `Confirmar las ${ready.length}`.slice(0, 20) }, { id: `lcan:${loteId}`, title: 'Cancelar lote' }] : []);
}
