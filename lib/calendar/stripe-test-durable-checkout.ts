import {
  prepareStripeTestCalendarIntent, createStripeTestCalendarSessionFromIntent,
  retrieveAttachedStripeTestCalendarSession, type CalendarReservationSnapshot,
  type StripeTestCalendarIntent, type StripeTestCheckoutConfig,
} from './stripe-test-checkout';

// REVIEW ONLY: server-side orchestration, not an HTTP handler or DB adapter.
// Every port operation must use the same trusted, server-derived capability +
// donor-attempt binding. No tenant/player/amount/session values from a browser.
export type DurableCheckoutState = Readonly<{
  binding: string; // opaque internal scope+attempt identity, never a public token
  reservation: CalendarReservationSnapshot;
  intent: StripeTestCalendarIntent | null;
  observedSessionId: string | null;
  attachedSessionId: string | null;
}>;
export interface AuthorizedDurableCheckoutStore {
  // Under participant/capability/reservation lock: return existing immutable
  // intent OR create once on unexpired HELD; quarantine inventory and commit.
  // Factory is synchronous, using trusted snapshot and authoritative DB clock.
  // Return only primary, committed state. Never perform remote IO under lock.
  readOrCommitIntent(build: (r: CalendarReservationSnapshot, dbEpoch: number) => StripeTestCalendarIntent): Promise<DurableCheckoutState>;
  // Fresh primary read; recheck same capability and attempt including revocation.
  readAuthorized(): Promise<DurableCheckoutState>;
  // Append exact verified session to committed intent. Conflict fails closed.
  // Recheck authorization; commit before returning. Never overwrite.
  recordObserved(intent: StripeTestCalendarIntent, sessionId: string): Promise<void>;
  // Only attach exact observed session under the same lock, scope and expiry
  // rules. Late unresolved holds must remain quarantined for worker review.
  attachObserved(intent: StripeTestCalendarIntent, sessionId: string): Promise<void>;
}
const sessionPattern = /^cs_test_[A-Za-z0-9_]{3,248}$/;
const now = (config: StripeTestCheckoutConfig) => config.nowEpochSeconds ?? Math.floor(Date.now()/1000);
const unavailable = () => new Error('TEST checkout unavailable; retry or reconcile.');
const sameIntent = (a: StripeTestCalendarIntent, b: StripeTestCalendarIntent) =>
  a.reservationId === b.reservationId && a.createdAtEpochSeconds === b.createdAtEpochSeconds &&
  a.expiresAtEpochSeconds === b.expiresAtEpochSeconds && a.amountCents === b.amountCents &&
  a.idempotencyKey === b.idempotencyKey && a.body === b.body;

function validate(s: DurableCheckoutState, config: StripeTestCheckoutConfig, initial?: DurableCheckoutState) {
  if (!s.binding || !s.intent || !['HELD','CHECKOUT_PENDING'].includes(s.reservation.status)) throw unavailable();
  const expected = prepareStripeTestCalendarIntent({...s.reservation,status:'HELD'},config.siteOrigin,s.intent.createdAtEpochSeconds);
  if (!sameIntent(s.intent, expected)) throw unavailable();
  if (initial && (s.binding !== initial.binding || !initial.intent || !sameIntent(s.intent,initial.intent) ||
      (initial.observedSessionId !== null && s.observedSessionId !== initial.observedSessionId) ||
      (initial.attachedSessionId !== null && s.attachedSessionId !== initial.attachedSessionId))) throw unavailable();
  if (s.observedSessionId !== null && !sessionPattern.test(s.observedSessionId)) throw unavailable();
  if (s.reservation.status === 'CHECKOUT_PENDING') {
    if (!s.attachedSessionId || s.attachedSessionId !== s.observedSessionId) throw unavailable();
  } else if (s.attachedSessionId !== null) throw unavailable();
  return s.intent;
}

/** Only return a URL after immutable intent, observation, authoritative attach,
 * fresh Stripe GET, and final capability/attempt/snapshot recheck. Never settle,
 * release inventory, expire an orphan, or infer outcome from a failed response. */
export async function startDurableAttachedStripeTestCalendarCheckout(
  store: AuthorizedDurableCheckoutStore, config: StripeTestCheckoutConfig,
): Promise<{id:string;url:string;expiresAtEpochSeconds:number}> {
  try {
    // Reject accidental live configuration before even creating an intent.
    if (!/^sk_test_[A-Za-z0-9_]+$/.test(config.secretKey)) throw unavailable();
    let first: DurableCheckoutState;
    try {
      first = await store.readOrCommitIntent((r,t) => prepareStripeTestCalendarIntent(r,config.siteOrigin,t));
    } catch {
      // Lost first-write response: only a confirmed committed intent may proceed.
      first = await store.readAuthorized();
    }
    const intent = validate(first,config);
    const read = async () => { const s = await store.readAuthorized(); validate(s,config,first); return s; };
    let current = await read();
    if (!current.observedSessionId) {
      let created: {id:string;expiresAtEpochSeconds:number}|undefined;
      try { created = await createStripeTestCalendarSessionFromIntent(current.reservation,intent,config); }
      catch { /* provider failure may have committed; never release */ }
      if (created) {
        try { await store.recordObserved(intent,created.id); }
        catch { /* response may be lost or conflict; authoritative read below */ }
      }
      current = await read();
      if (!current.observedSessionId || (created && current.observedSessionId !== created.id)) throw unavailable();
    }
    const sessionId = current.observedSessionId;
    if (!sessionId) throw unavailable();
    if (current.reservation.status === 'HELD') {
      // Avoid attempting a stale attach; port additionally enforces HELD TTL.
      if (now(config) >= intent.expiresAtEpochSeconds) throw unavailable();
      try { await store.attachObserved(intent,sessionId); }
      catch { /* may have committed; only read can resolve */ }
      current = await read();
    }
    if (current.reservation.status !== 'CHECKOUT_PENDING' || current.attachedSessionId !== sessionId || current.observedSessionId !== sessionId) throw unavailable();
    const session = await retrieveAttachedStripeTestCalendarSession(current.reservation,intent,sessionId,config);
    const final = await read();
    const t = now(config);
    if (final.reservation.status !== 'CHECKOUT_PENDING' || final.attachedSessionId !== sessionId || final.observedSessionId !== sessionId ||
        !Number.isSafeInteger(t) || t >= session.expiresAtEpochSeconds || t < intent.createdAtEpochSeconds) throw unavailable();
    return session;
  } catch {
    // Never surface provider body, raw token, SQL errors, or URL on uncertainty.
    throw unavailable();
  }
}
