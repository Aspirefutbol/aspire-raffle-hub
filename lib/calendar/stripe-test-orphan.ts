import {
  createStripeTestCalendarCheckout,
  type CalendarReservationSnapshot,
  type StripeTestCheckoutConfig,
} from "./stripe-test-checkout";

/**
 * Server-side TEST-only checkout association.
 *
 * The returned Stripe URL MUST NOT reach a browser until an authorized
 * trusted database transaction has attached the exact session to the held
 * reservation. The attachment callback is not an exposed RPC or public API.
 * An ambiguous attachment result must NOT expire Stripe's session: the
 * database may have committed before a response was lost. The caller must
 * reconcile authoritative database state before performing separate cleanup.
 * No checkout URL is returned on uncertainty.
 */
export type AttachedCalendarTestCheckout = {
  id: string;
  status: "CHECKOUT_PENDING";
  checkout_session_id: string;
};

type StripeExpiredSession = {
  id?: unknown;
  livemode?: unknown;
  status?: unknown;
  payment_status?: unknown;
  mode?: unknown;
  client_reference_id?: unknown;
  metadata?: unknown;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TEST_SESSION = /^cs_test_[A-Za-z0-9_]{3,248}$/;

/**
 * Explicitly expire a Stripe TEST session created for a reservation, then
 * verify Stripe confirms it is terminally expired and unpaid. This never
 * releases database day inventory; that requires independent DB state checks.
 */
export async function expireOrphanedCalendarTestSession(
  sessionId: string,
  reservationId: string,
  config: Pick<StripeTestCheckoutConfig, "secretKey" | "request">,
): Promise<void> {
  if (!/^sk_test_[A-Za-z0-9_]+$/.test(config.secretKey)) {
    throw new Error("Only a server-side Stripe TEST key is allowed.");
  }
  if (!TEST_SESSION.test(sessionId) || !UUID.test(reservationId)) {
    throw new Error("Invalid Stripe TEST orphan identifiers.");
  }

  const request = config.request ?? fetch;
  const url = "https://api.stripe.com/v1/checkout/sessions/" + encodeURIComponent(sessionId);
  const headers = { Authorization: `Bearer ${config.secretKey}` };
  const matchesUnpaidTestSession = (session: StripeExpiredSession | null): boolean =>
    !!session && session.id === sessionId && session.livemode === false &&
    session.mode === "payment" && session.payment_status === "unpaid" &&
    session.client_reference_id === reservationId &&
    !!session.metadata && typeof session.metadata === "object" &&
    (session.metadata as Record<string, unknown>).reservation_id === reservationId;

  // This Stripe preflight is not proof of database orphanhood. The trusted
  // caller must separately serialize cleanup against attachment; no inventory
  // can be released on the basis of this transport helper alone.
  const preflight = await request(url, { method: "GET", headers, cache: "no-store" });
  if (!preflight.ok) {
    throw new Error(`Stripe TEST orphan retrieval failed (HTTP ${preflight.status}).`);
  }
  const current = await preflight.json() as StripeExpiredSession | null;
  if (!matchesUnpaidTestSession(current)) {
    throw new Error("Stripe did not confirm a matching unpaid TEST orphan before expiry.");
  }
  if (current?.status === "expired") return;
  if (current?.status !== "open") {
    throw new Error("Stripe TEST orphan is not open or terminally expired.");
  }

  const response = await request(url + "/expire", { method: "POST", headers, cache: "no-store" });
  if (!response.ok) {
    // Never include the Stripe error body or a secret in an error message.
    throw new Error(`Stripe TEST orphan expiry failed (HTTP ${response.status}).`);
  }
  const expired = await response.json() as StripeExpiredSession | null;
  if (!matchesUnpaidTestSession(expired) || expired?.status !== "expired") {
    throw new Error("Stripe did not confirm a matching expired/unpaid TEST orphan.");
  }
}

export async function startAttachedStripeTestCalendarCheckout(
  reservation: CalendarReservationSnapshot,
  config: StripeTestCheckoutConfig,
  attach: (
    reservationId: string,
    sessionId: string,
    expiresAtIso: string,
  ) => Promise<AttachedCalendarTestCheckout>,
): Promise<{ id: string; url: string; expiresAtEpochSeconds: number }> {
  const session = await createStripeTestCalendarCheckout(reservation, config);
  try {
    // Attach must atomically verify authorization, HELD status, day ownership,
    // session expiry and idempotency under the private database lock.
    const result = await attach(
      reservation.id,
      session.id,
      new Date(session.expiresAtEpochSeconds * 1000).toISOString(),
    );
    if (result.id !== reservation.id ||
        result.checkout_session_id !== session.id ||
        result.status !== "CHECKOUT_PENDING") {
      throw new Error("Calendar checkout attachment did not reconcile.");
    }
  } catch {
    // A rejected response is not proof that attachment did not commit.
    // Expiring here could invalidate a session already associated with a
    // CHECKOUT_PENDING reservation after a lost database response.
    //
    // Never expose the checkout URL on an ambiguous outcome. A trusted
    // caller must re-read the authoritative reservation/session association
    // before invoking expireOrphanedCalendarTestSession, and must not release
    // inventory on this catch path.
    throw new Error(
      "TEST checkout attachment outcome is uncertain; reconcile authoritative reservation state before orphan cleanup.",
    );
  }

  return session;
}
