// HTTP-independent dispatch operations for a given actor (user id, or null = user zero).
// The WhatsApp assistant (M5) calls these directly; the HTTP routes are thin wrappers.
import { randomUUID } from 'node:crypto';
import { ApiError } from '../http/errors.js';
import { parsePreparar } from '../validation.js';
import { assertTokenSecret, signToken } from '../token.js';
import { withLock } from '../store/locks.js';
import { assertActorActive, openActorSession, sessionKey } from '../silogtran/userSession.js';
import { buscarSolicitud } from '../silogtran/solicitud.js';
import { runPreparation } from '../silogtran/preparar.js';
import { readVisorList } from '../silogtran/lista.js';
import { plateStatus } from '../silogtran/placa.js';
import { precheckEntes } from '../silogtran/entes.js';
import { readRndc } from '../silogtran/grabar.js';
import { getUser } from '../store/usuarios.js';
import { timed } from '../perf.js';

export function assertNumero(raw) {
  const numero = String(raw ?? '').trim();
  if (!/^\d{4,20}$/.test(numero)) {
    throw new ApiError('INVALID_PARAMETER', 'El número de solicitud debe contener solo dígitos (4 a 20).', { status: 400 });
  }
  return numero;
}

// Every flow that uses a Silogtran cookie jar takes the jar's lock (see store/locks.js).
export async function consultSolicitud(userId, rawNumero) {
  const numero = assertNumero(rawNumero);
  await assertActorActive(userId);
  return timed('consult', () => withLock(sessionKey(userId), async () => {
    const { client } = await timed('session', () => openActorSession(userId));
    return timed('solicitud', () => buscarSolicitud(client, numero));
  }));
}

// Options (only the assistant uses them; the HTTP route and the MCP keep the plain behaviour):
//  - solicitud: the request already read in THIS turn (consultar_solicitud) so it is not read twice;
//  - precheckPlate: look the plate up in the vehicle master inside the same lock/session, before the slow preparation. A plate that does not
//    exist or is inactive returns { ok:false, plate:'missing'|'inactive' } without preparing anything (null/doubt never blocks). When the plate
//    exists, its entes are reviewed too: { ok:false, plate:'entes', placa, inactivos:[{roles,nombre,estado}] } lists the INACTIVE/ANULADO ones.
export async function prepareDispatch(userId, rawNumero, body, { solicitud = null, precheckPlate = false } = {}) {
  assertTokenSecret(); // fail before touching Silogtran
  const numero = assertNumero(rawNumero);
  const input = parsePreparar(body);
  await assertActorActive(userId);
  return timed('prepare', () => withLock(sessionKey(userId), async () => {
    const { client } = await timed('session', () => openActorSession(userId));
    if (precheckPlate) {
      const plate = await timed('plate', () => client.enqueue(() => plateStatus(client, input.placa))).catch((e) => { console.error('[placa] check skipped:', e?.code || e?.name || 'error'); return null; });
      if (plate === 'missing') return { ok: false, plate };
      if (plate === 'ok' || plate === 'inactive') {
        // The plate exists: look at ITS entes too (trailer, conductor, propietario, poseedor) and say which are inactive, instead of letting the
        // slow preparation fail with a generic «vehículo no activo». Only a clear INACTIVO/ANULADO blocks; any doubt (null) continues as before.
        const groups = await timed('review', () => client.enqueue(() => precheckEntes(client, input.placa, plate)));
        if (groups?.length) return { ok: false, plate: 'entes', placa: String(input.placa).toUpperCase(), inactivos: groups };
        if (plate === 'inactive') return { ok: false, plate };
      }
    }
    const { summary, item } = await runPreparation(client, numero, input, { solicitud });
    // uid is always written (null = user zero) so the token is bound to its owner.
    const token = signToken({ jti: randomUUID(), uid: userId ?? null, numero, item, input, anticipo: summary.anticipoSugerido });
    return { ok: true, resumen: summary, token, tokenExpiraEnSegundos: 900 };
  }));
}

// Requests with free slots for the "which can I dispatch?" question: one read of the viewer with the actor's own session.
// Returns every row of the viewer plus the actor's Silogtran user name (to show their own requests first).
export async function listSolicitudes(userId) {
  await assertActorActive(userId);
  const miUsuario = userId ? (await getUser(userId))?.silog_user ?? null : process.env.SILOG_USER ?? null;
  return withLock(sessionKey(userId), async () => {
    const { client } = await openActorSession(userId);
    return { rows: await client.enqueue(() => readVisorList(client)), miUsuario };
  });
}

// Quick read-only check of the plate in the vehicle master, BEFORE the slow dispatch preparation. 'ok' | 'missing' | 'inactive' | null (null = unknown:
// session busy, page changed, any error; the caller then just continues and the normal preparation decides).
export async function checkPlate(userId, placa) {
  try {
    await assertActorActive(userId);
    return await withLock(sessionKey(userId), async () => {
      const { client } = await openActorSession(userId);
      return client.enqueue(() => plateStatus(client, placa));
    });
  } catch (e) {
    console.error('[placa] check skipped:', e?.code || e?.name || 'error');
    return null;
  }
}

// Read-only: the Ministry (RNDC) state of one manifest, with the actor's own session. null = the screen shows no state.
export async function manifestStatus(userId, manifiesto) {
  const m = String(manifiesto ?? '').trim();
  if (!/^\d{3,20}$/.test(m)) throw new ApiError('INVALID_PARAMETER', 'El número de manifiesto debe contener solo dígitos.', { status: 400 });
  await assertActorActive(userId);
  return withLock(sessionKey(userId), async () => {
    const { client } = await openActorSession(userId);
    return client.enqueue(() => readRndc(client, m));
  });
}
