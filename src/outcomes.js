// Writes outcomes to the TMS exactly once.
//
// Each write is saved locally as "pending" with its Idempotency-Key BEFORE the first call.
// Whatever happens next (500, timeout, lost response, our own restart), the retry reuses the
// same key, so the TMS can recognise it and will not book twice.
import * as store from './db.js';
import { config } from './config.js';
import { TmsClient, TmsError, idempotencyKey } from './tms.js';
import { log } from './pii.js';

export const tmsFor = (apiKey, lane = 'live') => new TmsClient({
  baseUrl: config.tmsBaseUrl, apiKey, lane, limit: config.tmsRateLimit,
  onAttempt: (a) => (a.status === 0 || a.status >= 400) && log('tms_retry', a),
});

const EVENT = { reattempt: 'REATTEMPT_WRITTEN', address: 'ADDRESS_WRITTEN', 'payment-mode': 'PREPAID_WRITTEN', rto: 'RTO_WRITTEN', 'opt-out': 'OPT_OUT_WRITTEN' };

/** Does the shipment already show this write? Used when we never got an answer. */
export function isApplied(shipment, action, body) {
  switch (action) {
    case 'reattempt': return shipment.next_attempt?.date === body.date && shipment.next_attempt?.slot === body.slot;
    case 'address': return shipment.address?.pincode === body.pincode && shipment.address?.line1 === body.line1;
    case 'payment-mode': return /prepaid/i.test(shipment.payment_mode ?? '');
    case 'rto': return /^RTO/.test(shipment.status ?? '');
    case 'opt-out': return shipment.opted_out === true;
    default: return false;
  }
}

/**
 * @returns {{state: 'done'|'pending'|'rejected', result}}
 *   pending  = not confirmed yet; the background worker keeps trying with the same key
 *   rejected = the TMS refused it (a 4xx such as NOT_SERVICEABLE)
 */
export async function writeOutcome(conv, action, body) {
  // Asking again for what is already saved must not create a second booking.
  const last = store.lastDoneWrite(conv.tenant, conv.awb, action);
  if (last && last.body === JSON.stringify(body)) return { state: 'done', result: JSON.parse(last.result), repeated: true };

  // The count makes "Monday, then Tuesday, then Monday again" three distinct writes, while a
  // retry of any one of them (count unchanged) keeps its key.
  const revision = store.countDoneWrites(conv.tenant, conv.awb, action);
  const idemKey = idempotencyKey(conv.awb, action, body, revision);
  store.supersedePending(conv.tenant, conv.awb, action, idemKey);
  store.savePendingWrite({ idemKey, tenant: conv.tenant, awb: conv.awb, conversationId: conv.id, action, body });
  return attempt(store.getWrite(idemKey), conv);
}

async function attempt(write, conv) {
  const tms = tmsFor(conv.tmsApiKey);
  const body = JSON.parse(write.body);
  const done = (result, note = '') => {
    store.finishWrite(write.idem_key, 'done', result);
    store.addEvent(conv, EVENT[write.action], [describe(write.action, body), note].filter(Boolean).join(' '));
    return { state: 'done', result };
  };
  try {
    return done(await tms.write(write.awb, write.action, body, write.idem_key));
  } catch (err) {
    if (err instanceof TmsError && !err.retryable) {
      store.finishWrite(write.idem_key, 'rejected', err.body);
      store.addEvent(conv, 'TMS_REJECTED', `${write.action}: ${err.body?.error?.code ?? err.status}`);
      return { state: 'rejected', result: err.body };
    }
    const shipment = await tms.getShipment(write.awb).catch(() => null);
    if (shipment && isApplied(shipment, write.action, body)) return done(shipment, '(confirmed by reading the shipment)');
    store.finishWrite(write.idem_key, 'pending', { error: err.message });
    store.addEvent(conv, 'TMS_WRITE_PENDING', `${write.action}: will retry with the same key`);
    return { state: 'pending', result: null };
  }
}

/** Retries one pending write from the outbox. Called by the background worker. */
export const retryWrite = (write, conv) => attempt(write, conv);

function describe(action, body) {
  if (action === 'reattempt') return `${body.date} ${body.slot}`;
  if (action === 'address') return `pincode ${body.pincode}`;
  if (action === 'rto') return body.reason;
  return '';
}
