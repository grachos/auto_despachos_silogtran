// WhatsApp assistant flow for LINKED users: text turns, voice notes and the confirmation buttons.
//  - Agent turns and button presses of one user are serialized with a per-user chat lock.
//  - Nothing the model says can save: confirming happens ONLY when the user taps a button this server sent.
//  - Everything here runs in the background (waitUntil); on failure the person gets an apology, never silence.
import { runAgentTurn } from './agent.js';
import { makeExecutors } from './tools.js';
import { parseTabla } from './loteTabla.js';
import { saveLote, headerErrorText } from './lote.js';
import { LOTE_BUTTON, loteButtons } from '../lote/summary.js';
import { buildSummaryText, buildButtons, BUTTON_ID, resultText, EXPLAIN, CONFIRM_ERRORS } from './summary.js';
import { FIXED_REPLIES } from './tools.js';
import { peekToken } from '../token.js';
import { RESEND_ID, resendButton, parseResendRequest, resendReplyText } from '../ministerio/watch.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const LIMITS = { msg: Number(process.env.IA_MAX_MSG_HORA) || 40, voz: Number(process.env.IA_MAX_VOZ_HORA) || 15 };

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
// A short "yes"-like phrase ("sí", "sí, confírmalo", "dale, confirmo"). Anything with other words ("sí pero cambia la placa") is NOT one.
const YES_KEY = new Set(['si', 'claro', 'dale', 'ok', 'okay', 'listo', 'va', 'hagale', 'confirmo', 'confirma', 'confirmalo', 'confirmarlo', 'confirmar']);
const YES_FILLER = new Set(['de', 'una', 'por', 'favor', 'ya', 'gracias', 'entonces']);
export const isBareConfirm = (t) => {
  const w = norm(t).split(' ').filter(Boolean);
  return w.length > 0 && w.length <= 5 && w.every((x) => YES_KEY.has(x) || YES_FILLER.has(x)) && w.some((x) => YES_KEY.has(x));
};
// A bare "no" is NOT a cancel (it may answer another question of the assistant).
export const isBareCancel = (t) => /^(cancelar|cancela|cancelalo|olvidalo)$/.test(norm(t));

const SLOW_MS = 52_000;
const RESEND_USER_ERRORS = new Set(['INVALID_PARAMETER', 'MANIFEST_NOT_FOUND', 'MINISTRY_NOT_APPLICABLE', 'RESEND_LIMIT', 'MINISTRY_NO_HANDOFF', 'MINISTRY_BUTTON_NOT_FOUND', 'MINISTRY_UNREACHABLE', 'MINISTRY_REDIRECT_UNEXPECTED']);

const T = {
  noAi: (n) => `Hola ${n} 👋 Tu cuenta está vinculada, pero el asistente conversacional aún no está habilitado. Mientras tanto puedes revisar el manual: ${process.env.PUBLIC_BASE_URL || 'https://auto-despachos-silogtran.vercel.app'}/manual`,
  noVoice: 'Por ahora no puedo escuchar notas de voz. Escríbeme el despacho, por ejemplo: «Despacha la solicitud 0101072807 con la placa KNL058».',
  limit: 'Has enviado muchos mensajes seguidos. Espera un rato e intenta de nuevo.',
  busyChat: 'Sigo con tu mensaje anterior. Dame unos segundos y vuelve a escribir.',
  slow: 'Silogtran está tardando más de lo normal y no alcancé a terminar. Vuelve a enviarme el mensaje en un momento (si ya habías dado todos los datos, repítelos).',
  apology: 'Tuve un problema procesando tu mensaje. Intenta de nuevo en un momento.',
  cancelled: 'Listo, cancelé ese despacho. No se grabó nada.',
  voiceFail: 'No pude procesar tu nota de voz. Intenta de nuevo o escríbeme el mensaje.',
  voiceLong: 'Tu nota de voz es demasiado larga. Envíala más corta o escríbeme el mensaje.',
  voiceEmpty: 'No entendí la nota de voz. Intenta de nuevo hablando un poco más cerca, o escríbeme el mensaje.',
  resend: 'Para confirmar usa los botones del resumen. Te lo envío de nuevo:',
  buttonUnknown: 'No reconocí esa opción. Pídeme el despacho de nuevo.',
};

// d: { ia, chat, transcribe, downloadMedia, confirmDispatch, prepareDispatch, withLock, send(phone,text), sendButtons(phone,body,buttons), aiAvailable(), now(), services? }
export function createFlow(d0) {
  // The "typing…" dots disappear when the bot sends a message: after each interim "⏳" notice, show them again
  // (the inbound message id of the current turn travels in an AsyncLocalStorage; best effort).
  const turn_ = new AsyncLocalStorage();
  const d = Object.create(d0); // inherits (and sees later changes to) every dependency; only `send` is wrapped
  d.send = async (phone, text) => {
    await d0.send(phone, text);
    const id = turn_.getStore();
    if (id && d0.typing && /^⏳|^🎙️ Escuchando/.test(String(text))) Promise.resolve(d0.typing(id)).catch(() => {});
  };
  const log = (what, e) => console.error(`[ai] ${what}:`, e?.code || e?.name || 'error'); // codes only, never message text

  // One start line and one end line per background turn (kind + duration only; never message content).
  async function safe(phone, kind, fn) {
    const t0 = Date.now();
    console.log(`[ai] start ${kind}`);
    // Vercel kills the function at 60 s without any error path: a very slow Silogtran would leave the person in silence. Warn at 52 s.
    const slow = setTimeout(() => {
      console.error(`[ai] slow ${kind} after ${Date.now() - t0}ms`);
      d.send(phone, T.slow).catch(() => {});
    }, SLOW_MS);
    slow.unref?.();
    try {
      await fn();
      console.log(`[ai] done ${kind} ${Date.now() - t0}ms`);
    } catch (e) {
      log(`failed ${kind} after ${Date.now() - t0}ms`, e);
      try { await d.send(phone, T.apology); } catch (e2) { log('apology not sent', e2); }
    } finally {
      clearTimeout(slow);
    }
  }

  async function underChatLock(phone, link, fn) {
    let locked = true;
    try {
      return await d.withLock(`chat:${link.userId}`, async () => { locked = false; return fn(); });
    } catch (e) {
      if (locked && e?.code === 'USER_BUSY') return void (await d.send(phone, T.busyChat));
      throw e;
    }
  }

  // Text + buttons; the body of a button message is limited to ~1000 characters (longer: text first, buttons after). If WhatsApp
  // refuses the buttons the text still reaches the person.
  async function sendWithButtons(phone, text, buttons, shortBody = 'Elige una opción:') {
    try {
      if (text.length <= 1000) await d.sendButtons(phone, text, buttons);
      else { await d.send(phone, text); await d.sendButtons(phone, shortBody, buttons); }
    } catch {
      await d.send(phone, text);
    }
  }

  // M7.2: «Preparar» on a batch echo: starts the queue (one row per invocation) and answers at once; the summary arrives when done.
  async function startLoteFlow(phone, link, id) {
    const lote = await d.lote?.start(id, link.userId, phone);
    if (!lote) return void (await d.send(phone, 'Ese lote ya no está vigente (vence a la hora) o ya lo preparaste. Mándame la tabla otra vez.'));
    const count = lote.filas?.length ?? 0;
    await d.send(phone, `⏳ Preparando ${count} ${count === 1 ? 'despacho' : 'despachos'} en Silogtran, uno por uno (unos ${Math.max(1, Math.round((count * 18) / 60))} min). Te mando un solo resumen al terminar; no se graba nada todavía.`);
    if (!(await d.lote.kick(id, 1))) {
      await d.lote.cancel(id, link.userId);
      await d.send(phone, 'No pude iniciar la preparación del lote. Mándame la tabla de nuevo en un momento.');
    }
  }
  async function cancelLoteFlow(phone, link, id) {
    const confirming = (await d.lote?.get?.(id))?.status === 'CONFIRMING';
    const ok = await d.lote?.cancel(id, link.userId);
    if (!ok) return void (await d.send(phone, 'Ese lote ya no estaba activo.'));
    await d.send(phone, confirming
      ? 'Listo: no confirmaré las filas que faltan. Lo que ya se grabó se queda en Silogtran; en un momento te mando el detalle.'
      : 'Listo, cancelé el lote. No se grabó nada.');
  }
  // M7.3: «Confirmar las N» on the prepared-batch summary. THIS one saves in Silogtran (and moves the advance): the rows are the ones
  // the person already saw, saved in series by the confirmation queue; the result arrives as ONE message.
  async function confirmLoteFlow(phone, link, id) {
    const r = await d.lote?.confirm(id, link.userId, phone);
    if (!r?.ok) {
      if (r?.reason === 'EXPIRED') {
        const filas = r.filas ?? [];
        const nid = await d.lote.redraft(link.userId, filas, r.texto);
        return void (await d.sendButtons(phone, 'Lo preparado venció (dura 15 minutos) y no se grabó nada. ¿Lo preparo de nuevo con las mismas filas?', loteButtons(nid, { valid: filas.length, bad: 0 })));
      }
      return void (await d.send(phone, 'Ese lote ya no está vigente: ya se confirmó, se canceló o se reemplazó por otro. Si lo necesitas, mándame la tabla otra vez.'));
    }
    await d.send(phone, `⏳ Confirmando ${r.count} ${r.count === 1 ? 'despacho' : 'despachos'} en Silogtran, uno por uno (unos ${Math.max(1, Math.round((r.count * 25) / 60))} min). Esto SÍ graba. Te mando un solo mensaje con el resultado de cada uno.`);
    if (!(await d.lote.kickConfirm(id, r.first))) {
      await d.lote.abortConfirm(id); // nothing was saved: the person can press «Confirmar» again
      await d.send(phone, 'No pude iniciar la confirmación del lote; no se grabó nada. Vuelve a pulsar «Confirmar» en un momento.');
    }
  }

  async function sendSummary(phone, pendingId, resumen, lead) {
    if (lead) await d.send(phone, lead);
    const text = buildSummaryText(resumen);
    const buttons = buildButtons(pendingId, resumen);
    if (text.length <= 1000) await d.sendButtons(phone, text, buttons);
    else { await d.send(phone, text); await d.sendButtons(phone, '¿Confirmo el despacho?', buttons); }
  }

  async function turn(phone, link, text) {
    const uid = link.userId;
    const history = await d.ia.recentHistory(uid);
    // A bare "sí" answering the assistant's own confirmation question («¿0 pesos para el poseedor?») confirms the values
    // written in that question: the external-vehicle check then reads that question too.
    const lastBot = [...history].reverse().find((m) => m.role === 'assistant')?.content ?? '';
    const statedText = isBareConfirm(text) && lastBot ? `${lastBot}\n${text}` : text;
    // Fixed-format table (header + one line per dispatch): read by code, no model. Anything else goes to the model as before.
    const tabla = parseTabla(text);
    if (tabla.kind !== 'none') {
      const saved = tabla.kind === 'header_error' ? null : await saveLote({ userId: uid, rawRows: tabla.rows, userText: text, fromModel: false, services: d.services });
      const reply = saved ? saved.reply : headerErrorText(tabla.error);
      await d.ia.addMessage(uid, 'user', text);
      await d.ia.addMessage(uid, 'assistant', saved ? 'Leí la tabla de despachos y se la mostré a la persona; todavía no preparé nada en Silogtran.' : reply);
      if (saved?.buttons?.length) await sendWithButtons(phone, reply, saved.buttons, '¿Preparo el lote?');
      else await d.send(phone, reply);
      return;
    }
    const out = await runAgentTurn(
      { nombre: link.nombre, text, history, now: d.now() },
      { chat: d.chat, executors: makeExecutors({ userId: uid, send: (t) => d.send(phone, t), userText: statedText, services: d.services }) },
    );
    await d.ia.addMessage(uid, 'user', text);
    if (out.kind === 'pending') {
      await d.ia.addMessage(uid, 'assistant', `Preparé el despacho de la solicitud ${out.numero}; estoy esperando que confirmes con los botones.`);
      await sendSummary(phone, out.id, out.resumen);
    } else {
      await d.ia.addMessage(uid, 'assistant', out.text);
      if (out.buttons?.length) await sendWithButtons(phone, out.text, out.buttons, '¿Preparo el lote?');
      else await d.send(phone, out.text);
    }
    d.ia.pruneOld(uid).catch(() => {});
  }

  // A typed/spoken "sí" never confirms: it re-sends the buttons. A typed "cancelar" cancels the pending one.
  async function typedAnswer(phone, link, text) {
    const pend = await d.ia.latestPending(link.userId);
    if (!pend || pend.resumen?.origen === 'mcp') return false; // MCP summaries are confirmed in that chat, never by WhatsApp buttons
    if (isBareConfirm(text)) { await sendSummary(phone, pend.id, pend.resumen, T.resend); return true; }
    if (isBareCancel(text)) { await d.ia.cancelPending(pend.id, link.userId); await d.send(phone, T.cancelled); return true; }
    return false;
  }

  async function onText({ phone, link, text, msgId }) {
    return turn_.run(msgId, () => onText_({ phone, link, text }));
  }
  async function onText_({ phone, link, text }) {
    if (!d.aiAvailable()) return void (await d.send(phone, T.noAi(link.nombre)));
    await safe(phone, 'text', async () => {
      if ((await d.ia.usageCount(link.userId, 'msg')) >= LIMITS.msg) return void (await d.send(phone, T.limit));
      await underChatLock(phone, link, async () => {
        if (await resendRequest(phone, link, text)) return;
        if (await typedAnswer(phone, link, text)) return;
        await d.ia.recordUsage(link.userId, 'msg');
        await turn(phone, link, text);
      });
    });
  }

  async function onVoice({ phone, link, mediaId, msgId }) {
    return turn_.run(msgId, () => onVoice_({ phone, link, mediaId }));
  }
  async function onVoice_({ phone, link, mediaId }) {
    if (!d.aiAvailable()) return void (await d.send(phone, T.noVoice));
    await safe(phone, 'voice', async () => {
      if ((await d.ia.usageCount(link.userId, 'voz')) >= LIMITS.voz) return void (await d.send(phone, T.limit));
      await underChatLock(phone, link, async () => {
        await d.ia.recordUsage(link.userId, 'voz');
        await d.send(phone, '🎙️ Escuchando tu nota de voz…');
        let transcript;
        try {
          const { data, mime } = await d.downloadMedia(mediaId);
          transcript = await d.transcribe(data, mime);
        } catch (e) {
          log('voice', e);
          return void (await d.send(phone, e?.code === 'MEDIA_TOO_LARGE' ? T.voiceLong : T.voiceFail));
        }
        if (!transcript) return void (await d.send(phone, T.voiceEmpty));
        await d.send(phone, `🎙️ Entendí: «${transcript}»`); // deterministic echo: a misheard plate/number is visible right away
        if (await resendRequest(phone, link, transcript)) return;
        if (await typedAnswer(phone, link, transcript)) return;
        await d.ia.recordUsage(link.userId, 'msg');
        await turn(phone, link, transcript);
      });
    });
  }

  async function explain(id, uid) {
    const row = await d.ia.getPending(id);
    return EXPLAIN[d.pendingProblem(row, uid)] ?? 'No pude usar ese botón. Pídeme el despacho de nuevo.';
  }

  const againButton = (id) => [{ id: `rep:${id}`, title: 'Preparar de nuevo' }];

  // "Preparar de nuevo": re-runs preparar with the SAME data of an expired/obsolete summary of this user (no AI involved).
  async function reprepare(phone, link, id) {
    const uid = link.userId;
    const row = await d.ia.getPending(id);
    if (!row || row.user_id !== uid) return void (await d.send(phone, EXPLAIN.NOT_FOUND));
    if (['USED', 'CANCELLED', 'PROCESSING'].includes(row.status)) return void (await d.send(phone, EXPLAIN[row.status]));
    if (await d.ia.newerPendingExists(uid, row.created_at)) return void (await d.send(phone, 'Ya preparé un resumen más reciente; usa sus botones.'));
    if (row.status === 'PENDING' && new Date(row.expires_at) > d.now()) return void (await sendSummary(phone, row.id, row.resumen, 'Ese resumen sigue vigente. Aquí están los botones:'));
    const p = peekToken(row.token); // our own stored token: used only to recover the original data
    const input = p?.input;
    if (!input?.placa || !p?.numero) return void (await d.send(phone, 'No pude recuperar los datos de ese despacho. Pídemelo de nuevo.'));
    const past = [input.citaCargue, input.citaDescargue].some((c) => !c || new Date(`${c.fecha}T${c.hora}-05:00`) <= d.now());
    if (past) return void (await d.send(phone, 'Alguna de las citas de ese despacho ya pasó. Dime las fechas y horas nuevas de cargue y descargue para prepararlo.'));
    await d.send(phone, '⏳ Preparando de nuevo el despacho en Silogtran… puede tardar unos segundos.');
    try {
      const r = await d.prepareDispatch(uid, p.numero, { ...input, item: p.item ?? input.item ?? null });
      if (r.resumen.tipoAfiliado === 'EXTERNO') {
        const old = row.resumen?.eleccion;
        const ok = old && r.resumen.beneficiarios?.some((o) => o.id === old.beneficiario?.id) && old.anticipo <= r.resumen.anticipoSugerido;
        if (!ok) return void (await d.send(phone, 'Ese vehículo es externo y el anticipo máximo cambió. Dime de nuevo a quién va el anticipo (conductor o poseedor) y cuánto.'));
        r.resumen.eleccion = old;
      }
      const newId = await d.ia.createPending(uid, { numero: String(p.numero), token: r.token, resumen: r.resumen, anticipo: r.resumen.anticipoSugerido });
      await sendSummary(phone, newId, r.resumen);
    } catch (e) {
      log('reprepare', e);
      await d.send(phone, FIXED_REPLIES[e?.code] ?? (e?.message && e?.status && e.status < 500 ? `${e.message}` : `No pude preparar de nuevo (código ${e?.code ?? 'ERROR'}). Pídeme el despacho otra vez.`));
    }
  }

  // «Reenviar al Ministerio»: same as the «Enviar Ministerio» button in Silogtran. Only the owner's own Vehículos Activos dispatches
  // (resendToMinistry checks it), max 3 resends per manifest. Never asks the model: the reply is written by code.
  async function resendManifest(phone, link, m) {
    if (!d.resend) return void (await d.send(phone, 'El reenvío al Ministerio no está disponible por ahora.'));
    await d.send(phone, `⏳ Reenviando el manifiesto ${m} al Ministerio… puede tardar hasta un minuto.`);
    let r;
    try {
      r = await d.resend(link.userId, m);
    } catch (e) {
      log('resend', e);
      return void (await d.send(phone, RESEND_USER_ERRORS.has(e?.code) ? e.message : `No pude reenviar el manifiesto ${m} ahora (código ${e?.code ?? 'ERROR'}). Intenta de nuevo en unos minutos.`));
    }
    const text = resendReplyText(m, r);
    if (r.estado === 'RADICADO' && r.pdf && d.sendLinkButton) {
      return void (await d.sendLinkButton(phone, text, 'Imprimir manifiesto', r.pdf).catch(() => d.send(phone, `${text}\n📄 Manifiesto en PDF (con el código QR): ${r.pdf}`)));
    }
    if (r.estado !== 'RADICADO' && Number(r.intentosRestantes) > 0) {
      // The resend already happened: a refused/oversized button message must still deliver the text (WhatsApp cuts bodies at 1024).
      if (text.length > 1000) { await d.send(phone, text); return void (await d.sendButtons(phone, '¿Lo reenvío otra vez?', resendButton(m)).catch(() => {})); }
      return void (await d.sendButtons(phone, text, resendButton(m)).catch(() => d.send(phone, text)));
    }
    await d.send(phone, text);
  }
  async function resendRequest(phone, link, text) {
    const req = parseResendRequest(text);
    if (!req) return false;
    if (!req.manifiesto) {
      await d.send(phone, req.varios ? 'Veo varios números. Dime solo el del manifiesto, por ejemplo: «reenvía el manifiesto 0101227492».' : 'Dime el número del manifiesto que quieres reenviar al Ministerio, por ejemplo: «reenvía el manifiesto 0101227492».');
      return true;
    }
    await resendManifest(phone, link, req.manifiesto);
    return true;
  }

  async function onButton({ phone, link, buttonId, msgId }) {
    return turn_.run(msgId, () => onButton_({ phone, link, buttonId }));
  }
  async function onButton_({ phone, link, buttonId }) {
    const rm = RESEND_ID.exec(String(buttonId));
    if (rm) return safe(phone, 'button:rmin', () => underChatLock(phone, link, () => resendManifest(phone, link, rm[1])));
    const lb = LOTE_BUTTON.exec(String(buttonId));
    if (lb) return safe(phone, `button:${lb[1]}`, () => underChatLock(phone, link, () => (lb[1] === 'lprep' ? startLoteFlow(phone, link, lb[2]) : lb[1] === 'lconf' ? confirmLoteFlow(phone, link, lb[2]) : cancelLoteFlow(phone, link, lb[2]))));
    const m = BUTTON_ID.exec(String(buttonId));
    if (!m) return void (await d.send(phone, T.buttonUnknown));
    const [, kind, id] = m;
    const uid = link.userId;
    await safe(phone, `button:${kind}`, () =>
      underChatLock(phone, link, async () => {
        if (kind === 'rep') return reprepare(phone, link, id);
        if (kind === 'canc') return void (await d.send(phone, (await d.ia.cancelPending(id, uid)) ? T.cancelled : await explain(id, uid)));
        const row = await d.ia.claimPending(id, uid); // atomic: owner + still PENDING + not expired + latest (older ones are SUPERSEDED)
        if (!row) {
          const why = d.pendingProblem(await d.ia.getPending(id), uid);
          if (why === 'EXPIRED') return void (await d.sendButtons(phone, EXPLAIN.EXPIRED, againButton(id)));
          return void (await d.send(phone, await explain(id, uid)));
        }
        // External vehicles confirm ONLY with the beneficiary/value shown in the summary (cok); internals only with total/zero.
        const external = row.resumen?.tipoAfiliado === 'EXTERNO';
        const el = row.resumen?.eleccion;
        if (external !== (kind === 'cok') || (external && !el?.beneficiario?.id)) {
          await d.ia.finishPending(id, 'PENDING');
          return void (await d.send(phone, 'Ese botón no corresponde a este resumen. Pídeme el despacho de nuevo.'));
        }
        await d.send(phone, '⏳ Confirmando el despacho en Silogtran… puede tardar hasta un minuto.');
        try {
          const args = external ? { anticipo: el.anticipo, beneficiario: el.beneficiario.id } : { anticipo: kind === 'ctot' ? 'total' : 'cero' };
          const r = await d.confirmDispatch(row.numero, { token: row.token, ...args });
          await d.ia.finishPending(id, 'USED');
          const pdf = r.documents?.manifiestoPdf;
          if (pdf && d.sendLinkButton) {
            // The manifest PDF goes as a link button «Imprimir manifiesto»; if WhatsApp refuses it, the plain text carries the link.
            await d.sendLinkButton(phone, resultText(r, row.resumen, { withLink: false }), 'Imprimir manifiesto', pdf).catch(async () => d.send(phone, resultText(r, row.resumen)));
          } else await d.send(phone, resultText(r, row.resumen));
          // Vehículos Activos trips go to the Ministry: if no filing number yet, wait for it in the background and tell the person.
          if (!r.repeated && r.ministerio !== 'NO_APLICA' && !r.rndc?.migrated && r.documents?.manifiesto) {
            const t = peekToken(row.token);
            await d.watchMinistry?.({ phone, manifiesto: r.documents.manifiesto, jti: t?.jti ?? null, uid: t?.uid ?? null });
          }
        } catch (e) {
          log('confirm', e);
          const map = CONFIRM_ERRORS[e?.code];
          await d.ia.finishPending(id, map?.final ?? 'PENDING');
          if (map?.again) await d.sendButtons(phone, map.text, againButton(id));
          else await d.send(phone, map?.text ?? `No pude completar el despacho (código ${e?.code ?? 'ERROR'}). Puedes volver a pulsar el botón en unos minutos.`);
        }
      }),
    );
  }

  return { onText, onVoice, onButton };
}
