// Real dependencies of the assistant flow.
import * as ia from '../store/ia.js';
import { withLock } from '../store/locks.js';
import { chatComplete, transcribe, aiAvailable } from './openai.js';
import { downloadMedia } from '../whatsapp/media.js';
import { sendText, sendButtons, sendLinkButton } from '../whatsapp/api.js';
import { confirmDispatch } from '../confirmar.js';
import { prepareDispatch } from '../dispatch/service.js';
import { startMinistryWatch } from '../ministerio/watch.js';
import { resendToMinistry } from '../ministerio/resend.js';
import { startLote, cancelLote, getLote, abortConfirm, createLote } from '../store/lotes.js';
import { kickLoteStep, kickLoteConfirm } from '../lote/worker.js';
import { startLoteConfirm } from '../lote/confirm.js';
import { createFlow } from './flow.js';

export const realFlow = createFlow({
  ia: { ...ia },
  pendingProblem: ia.pendingProblem,
  chat: chatComplete,
  transcribe,
  downloadMedia: (id) => downloadMedia(id),
  confirmDispatch: (numero, o) => confirmDispatch(numero, { ...o, origen: 'whatsapp' }),
  watchMinistry: startMinistryWatch,
  resend: resendToMinistry,
  prepareDispatch,
  lote: {
    start: startLote, cancel: cancelLote, kick: kickLoteStep,
    get: getLote, confirm: startLoteConfirm, kickConfirm: kickLoteConfirm, abortConfirm,
    redraft: (userId, filas, texto) => createLote(userId, { filas, texto }), // the same valid rows as a fresh draft (when what was prepared expired)
  },
  withLock: (key, fn) => withLock(key, fn),
  send: sendText,
  sendButtons,
  sendLinkButton,
  aiAvailable,
  now: () => new Date(),
});
