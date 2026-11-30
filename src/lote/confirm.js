// M7.3: confirmation of a prepared batch. ONE button confirms every ✅ row (the person already saw each one in the summary); the rows are
// saved in series (they share the person's Silogtran session lock) by a time-budgeted queue, exactly like the preparation queue:
// one invocation confirms rows while it has time and only then hands the rest over (Vercel answers 508 to the 5th chained call).
// Each row keeps every protection of a single confirmation: its pending is claimed atomically (owner, still PENDING, not expired), the
// signed token is one-use (jti), ANTICIPO_CHANGED and UNKNOWN results are reported per row, and a failed row never stops the others.
import { peekToken } from '../token.js';
import { ApiError } from '../http/errors.js';
import * as lotes from '../store/lotes.js';
import * as ia from '../store/ia.js';
import { confirmDispatch } from '../confirmar.js';
import { startMinistryWatch } from '../ministerio/watch.js';
import { sendText, sendLinkButton } from '../whatsapp/api.js';
import { CONFIRM_ERRORS, EXPLAIN } from '../ai/summary.js';
import { MAX_INVOCATION_MS, ROW_RESERVE_MS, MAX_BUSY_ATTEMPTS, kickLoteConfirm } from './worker.js';

const clean = (v, n = 60) => String(v ?? '—').replace(/[\u0000-\u001f*_~`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export const realDeps = {
  store: lotes,
  ia,
  pendingProblem: ia.pendingProblem,
  confirmDispatch: (numero, o) => confirmDispatch(numero, { ...o, origen: 'whatsapp' }),
  peekToken,
  kick: kickLoteConfirm,
  send: sendText,
  sendLink: sendLinkButton,
  watch: startMinistryWatch,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

// Per-row texts (the single-dispatch texts say «pulsa el botón», which makes no sense inside a batch).
const ROW_ERRORS = {
  ANTICIPO_CHANGED: 'el anticipo cambió desde la preparación; prepárala de nuevo.',
  TOKEN_EXPIRED: 'la preparación venció (dura 15 minutos); prepárala de nuevo.',
  TOKEN_INVALID: 'no pude validar la preparación; prepárala de nuevo.',
  SOLICITUD_LOCKED: 'esa solicitud se estaba procesando en ese momento; envíala de nuevo.',
  CONFIRMATION_IN_PROGRESS: 'ya había una confirmación en proceso de esta fila; revísala en Silogtran antes de repetirla.',
  SAVE_REJECTED: 'Silogtran no guardó el despacho; revisa los datos.',
  USER_BUSY: 'tu sesión de Silogtran estaba ocupada; envíala de nuevo.',
  RELINK_REQUIRED: 'tu usuario o contraseña de Silogtran ya no son válidos; pide un link nuevo al administrador.',
  CREDENTIALS_INVALID: 'tu usuario o contraseña de Silogtran ya no son válidos; pide un link nuevo al administrador.',
  USER_NOT_ACTIVE: 'tu usuario no está activo.',
};
const UNKNOWN_TEXT = 'no sé si Silogtran lo guardó: REVÍSALO en Silogtran antes de repetirlo.';
const UNKNOWN_CODES = new Set(['CONFIRMATION_UNKNOWN', 'SAVE_RESULT_UNKNOWN']);

// Confirms ONE row. Returns 'skipped' (someone else took it), 'busy' (the session is busy: row released to retry) or 'done'.
async function confirmRow(loteId, n, lote, d) {
  const item = await d.store.claimConfirmItem(loteId, n);
  if (!item) return 'skipped';
  const t0 = d.now();
  let pend = null;
  let patch;
  try {
    pend = await d.ia.claimPending(item.pendiente_id, lote.user_id);
    if (!pend) {
      const why = d.pendingProblem(await d.ia.getPending(item.pendiente_id), lote.user_id);
      const text = why === 'EXPIRED' ? ROW_ERRORS.TOKEN_EXPIRED : why && EXPLAIN[why] ? `${EXPLAIN[why].replace(/\.$/, '')}.` : 'ya no está disponible; prepárala de nuevo.';
      patch = { conf_status: 'FAILED', conf_result: { code: why ?? 'NOT_AVAILABLE', text } };
    } else {
      const r = pend.resumen ?? {};
      const external = r.tipoAfiliado === 'EXTERNO';
      // Same rule as the single-dispatch buttons: an external confirms ONLY with the beneficiary/value stored at preparation; an internal
      // only with cero/total. Anything else means the stored preparation is not what we expect: do not save.
      let args = null;
      if (external) { if (r.eleccion?.beneficiario?.id != null) args = { anticipo: r.eleccion.anticipo, beneficiario: r.eleccion.beneficiario.id }; }
      else if (r.loteAnticipo === 'cero' || r.loteAnticipo === 'total') args = { anticipo: r.loteAnticipo };
      if (!args) {
        await d.ia.finishPending(pend.id, 'PENDING');
        pend = null;
        patch = { conf_status: 'FAILED', conf_result: { code: 'PREPARATION_INCOMPLETE', text: 'los datos de la preparación están incompletos; prepárala de nuevo.' } };
      } else {
        const t = d.peekToken?.(pend.token); // our own signed token: only to recover jti/uid for the Ministry watcher
        const res = await d.confirmDispatch(pend.numero, { token: pend.token, ...args });
        await d.ia.finishPending(pend.id, 'USED');
        pend = null;
        const docs = res.documents ?? {};
        patch = {
          conf_status: 'DONE',
          conf_result: {
            orden: docs.ordenCargue ?? null, remesa: docs.remesa ?? null, manifiesto: docs.manifiesto ?? null, transferencia: docs.transferencia ?? null,
            pdf: res.repeated ? null : docs.manifiestoPdf ?? null, ministerio: res.ministerio ?? null, migrated: !!res.rndc?.migrated, radicado: res.rndc?.radicado ?? null,
            repeated: !!res.repeated, jti: t?.jti ?? null, uid: t?.uid ?? null,
          },
        };
      }
    }
  } catch (e) {
    const code = e?.code ?? 'INTERNAL_ERROR';
    if (code === 'USER_BUSY' && item.conf_attempts < MAX_BUSY_ATTEMPTS) {
      if (pend) await d.ia.finishPending(pend.id, 'PENDING'); // nothing was saved: the same row is tried again in a moment
      await d.store.releaseConfirmItem(loteId, n);
      return 'busy';
    }
    console.error('[lote] confirm row failed:', code);
    // An ApiError (other than the «unknown result» ones) comes from the checks and the filling, i.e. BEFORE Grabar: nothing was saved.
    // Anything else may have happened after Silogtran saved: never offer it for retry, report it as «unknown».
    const beforeSave = e instanceof ApiError && !UNKNOWN_CODES.has(code);
    const map = CONFIRM_ERRORS[code];
    if (pend) await d.ia.finishPending(pend.id, map?.final ?? (beforeSave ? 'PENDING' : 'USED'));
    if (!beforeSave) patch = { conf_status: 'UNKNOWN', conf_result: { code, text: UNKNOWN_TEXT } };
    else patch = { conf_status: 'FAILED', conf_result: { code, text: ROW_ERRORS[code] ?? clean(e.message, 160) } };
  }
  await d.store.finishConfirmItem(loteId, n, { ...patch, conf_ms: d.now() - t0 });
  return 'done';
}

// Confirms row `n` and then the following ones, in series, while this invocation has time for one more. After the last one it sends the
// ONE final message. Idempotent: a taken row is skipped.
export async function runLoteConfirm({ l: loteId, n }, d = realDeps) {
  const started = d.now();
  const lote = await d.store.getLote(loteId);
  if (!lote || lote.status !== 'CONFIRMING') return; // cancelled, finished or never started
  let row = n;
  for (;;) {
    const outcome = await confirmRow(loteId, row, lote, d);
    if (outcome === 'skipped') return;
    let nextN = row; // busy: the same row again
    if (outcome === 'done') {
      const next = await d.store.nextConfirmItem(loteId);
      if (!next) break;
      nextN = next.n;
    } else await d.sleep(5_000);
    const cur = await d.store.getLote(loteId);
    if (!cur || cur.status !== 'CONFIRMING') break; // cancelled meanwhile: the rows not started are skipped, the summary still says what was saved
    if (d.now() - started + ROW_RESERVE_MS <= MAX_INVOCATION_MS) { row = nextN; continue; }
    if (await d.kick(loteId, nextN)) return;
    // Could not hand over: nothing more is confirmed (they were NOT saved); the final message says which rows were left.
    await d.store.failPendingConfirm(loteId, 'KICK_FAILED', 'no alcancé a confirmarla (no se grabó); envíala de nuevo.');
    break;
  }
  await finishConfirm(loteId, lote, d);
}

// ---- the person pressed «Confirmar las N» -------------------------------------------------------------------------------------------
// { ok:true, count, first } | { ok:false, reason:'NOT_AVAILABLE'|'EMPTY' } | { ok:false, reason:'EXPIRED', filas, texto }
export async function startLoteConfirm(id, userId, phone, d = realDeps) {
  const lote = await d.store.getLote(id);
  if (!lote || lote.user_id !== userId || lote.status !== 'READY') return { ok: false, reason: 'NOT_AVAILABLE' };
  const items = (await d.store.listItems(id)).filter((i) => i.status === 'READY');
  if (!items.length) return { ok: false, reason: 'EMPTY' };
  const pends = await d.store.getPendingsByIds(items.map((i) => i.pendiente_id).filter(Boolean));
  const usable = items.every((i) => {
    const p = pends.find((x) => x.id === i.pendiente_id);
    return p && p.status === 'PENDING' && new Date(p.expires_at).getTime() > d.now();
  });
  if (!usable) return { ok: false, reason: 'EXPIRED', filas: lote.filas, texto: lote.texto };
  const started = await d.store.startConfirm(id, userId, phone); // atomic: a double tap starts it once
  if (!started) return { ok: false, reason: 'NOT_AVAILABLE' };
  return { ok: true, count: items.length, first: items[0].n };
}

// ---- the ONE final message ----------------------------------------------------------------------------------------------------------
export function loteResultText(items, { cancelled = false } = {}) {
  const conf = items.filter((i) => i.status === 'READY');
  const done = conf.filter((i) => i.conf_status === 'DONE').length;
  const head = cancelled
    ? `🛑 Lote cancelado a medias: ${done} de ${conf.length} despachos grabados`
    : done === conf.length ? `✅ Lote confirmado: ${done} de ${conf.length} despachos grabados` : `⚠️ Lote confirmado con novedades: ${done} de ${conf.length} despachos grabados`;
  const lines = [head, ''];
  for (const it of items) {
    const base = `${it.n}. `;
    const who = `Solicitud ${it.numero} · ${clean(it.input?.placa, 10)}`;
    if (it.status !== 'READY') { lines.push(`${base}➖ ${who}: no se confirmó (${clean(it.error_text || 'no se preparó', 100)})`); continue; }
    const r = it.conf_result ?? {};
    if (it.conf_status === 'DONE') {
      const parts = [`Orden ${r.orden ?? '—'}`, `Remesa ${r.remesa ?? '—'}`, `Manifiesto ${r.manifiesto ?? '—'}`];
      if (r.transferencia) parts.push(`Transferencia ${r.transferencia}`);
      lines.push(`${base}✅ ${who}${r.repeated ? ' (ya estaba confirmado)' : ''}`, `   ${parts.join(' · ')}${r.ministerio === 'NO_APLICA' ? ' · sin Ministerio (Empresas)' : r.migrated ? ` · radicado ${r.radicado}` : ''}`);
    } else if (it.conf_status === 'UNKNOWN') lines.push(`${base}⚠️ ${who}: ${clean(r.text || UNKNOWN_TEXT, 160)}`);
    else if (it.conf_status === 'FAILED') lines.push(`${base}❌ ${who}: ${clean(r.text || 'no se pudo confirmar.', 160)}`);
    else if (it.conf_status === 'SKIPPED') lines.push(`${base}⏹️ ${who}: no se confirmó (lote cancelado).`);
    else lines.push(`${base}⏳ ${who}: no alcanzó a confirmarse; revísala en Silogtran antes de repetirla.`);
  }
  const rows = items.filter((i) => i.conf_status === 'DONE');
  const waiting = rows.filter((i) => i.conf_result?.ministerio !== 'NO_APLICA' && !i.conf_result?.migrated);
  lines.push('');
  if (waiting.length) lines.push('Ministerio: te aviso por aquí cuando devuelva el radicado de cada manifiesto de Vehículos Activos.');
  if (items.some((i) => i.conf_status === 'UNKNOWN' || i.conf_status === 'CONFIRMING')) lines.push('Las filas ⚠️ revísalas en Silogtran antes de repetirlas.');
  return lines.join('\n').trim().slice(0, 3800);
}

async function finishConfirm(loteId, lote, d) {
  const cur = await d.store.getLote(loteId);
  if (cur?.status === 'CONFIRMING') await d.store.setLoteStatus(loteId, 'DONE', 'CONFIRMING');
  const items = await d.store.listItems(loteId);
  await d.send(lote.phone, loteResultText(items, { cancelled: cur?.status === 'CANCELLED' }));
  for (const it of items.filter((i) => i.conf_status === 'DONE')) {
    const r = it.conf_result ?? {};
    // One «Imprimir manifiesto» link button per saved dispatch (if WhatsApp refuses it, the text carries the link).
    if (r.pdf && d.sendLink) await d.sendLink(lote.phone, `Manifiesto ${r.manifiesto} · ${clean(it.input?.placa, 10)}`, 'Imprimir manifiesto', r.pdf).catch(() => d.send(lote.phone, `📄 Manifiesto ${r.manifiesto} (PDF): ${r.pdf}`)).catch(() => {});
  }
  // Vehículos Activos trips go to the Ministry: if no filing number yet, each manifest is watched in the background (its own chain).
  for (const it of items.filter((i) => i.conf_status === 'DONE')) {
    const r = it.conf_result ?? {};
    if (r.ministerio === 'NO_APLICA' || r.migrated || r.repeated || !r.manifiesto) continue;
    try { await d.watch?.({ phone: lote.phone, manifiesto: r.manifiesto, jti: r.jti ?? null, uid: r.uid ?? null }); } catch { console.error('[lote] ministry watch not started'); }
  }
}
