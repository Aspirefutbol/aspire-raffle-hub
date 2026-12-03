import { calendarImpactQuote, type CalendarMultiplier } from "./pricing";

/**
 * TEST-mode transport only. This helper is NOT a donor endpoint.
 * The caller must read a reservation from the trusted database, atomically
 * attach the returned cs_test_ session, then expose its URL. A success redirect
 * is never evidence of payment. Only a verified webhook can mark PAID.
 */
export type CalendarReservationSnapshot = {
  id: string;
  status: "HELD" | "CHECKOUT_PENDING" | "PAID" | "EXPIRED" | "CANCELLED" | "REFUNDED";
  days: number[];
  multiplier: CalendarMultiplier;
  baseCents: number;
  additionalImpactCents: number;
  totalCents: number;
};

type StripeCheckoutResponse = {
  id?: unknown;
  url?: unknown;
  mode?: unknown;
  livemode?: unknown;
  amount_total?: unknown;
  currency?: unknown;
  client_reference_id?: unknown;
  expires_at?: unknown;
  status?: unknown;
  payment_status?: unknown;
  metadata?: unknown;
};

export type StripeTestCheckoutConfig = {
  secretKey: string;
  siteOrigin: string;
  nowEpochSeconds?: number;
  request?: typeof fetch;
};

export type StripeTestCalendarIntent = Readonly<{
  reservationId: string;
  createdAtEpochSeconds: number;
  expiresAtEpochSeconds: number;
  amountCents: number;
  idempotencyKey: string;
  body: string;
}>;

/** Pure first-write parameters. Caller must commit them with the reservation
 * scope and quarantine its inventory BEFORE any outbound creation request. */
export function prepareStripeTestCalendarIntent(
  reservation: CalendarReservationSnapshot,
  siteOrigin: string,
  now: number,
): StripeTestCalendarIntent {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reservation.id)) {
    throw new Error("Invalid reservation identifier.");
  }
  if (reservation.status !== "HELD") {
    throw new Error("Only a held reservation can start TEST checkout.");
  }
  if (new Set(reservation.days).size !== reservation.days.length) throw new Error("Duplicate reservation days.");
  const quote = calendarImpactQuote(reservation.days, reservation.multiplier);
  if (quote.baseCents !== reservation.baseCents ||
      quote.additionalImpactCents !== reservation.additionalImpactCents ||
      quote.totalCents !== reservation.totalCents ||
      quote.totalCents < 100 || quote.totalCents > 248000) {
    throw new Error("The reserved sponsorship amount does not reconcile.");
  }

  const site = new URL(siteOrigin);
  if (site.username || site.password || site.search || site.hash ||
      (site.protocol !== "https:" &&
        !(site.protocol === "http:" && ["localhost", "127.0.0.1"].includes(site.hostname)))) {
    throw new Error("Use a trusted HTTPS site origin.");
  }
  const origin = site.origin;
  const success = new URL("/calendar/aspire-south?checkout=verifying", origin);
  const cancel = new URL("/calendar/aspire-south?checkout=cancelled", origin);
  // Stripe's hosted Checkout minimum session lifetime is 30 minutes.
  // CHECKOUT_PENDING inventory must not be reaped by the 15-minute HELD TTL.
  if (!Number.isSafeInteger(now) || now <= 0 || !Number.isSafeInteger(now + 2700)) throw new Error("Invalid clock.");
  const expiration = now + 45 * 60;

  const body = new URLSearchParams({
    mode: "payment",
    // Card-only keeps the v1 settlement path synchronous. Delayed payment
    // methods need a separately reviewed async-payment webhook state machine.
    "payment_method_types[0]": "card",
    locale: "auto",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(quote.totalCents),
    "line_items[0][price_data][product_data][name]": "Aspire South Calendar Sponsorship",
    "line_items[0][quantity]": "1",
    client_reference_id: reservation.id,
    "metadata[reservation_id]": reservation.id,
    "payment_intent_data[metadata][reservation_id]": reservation.id,
    success_url: success.toString(),
    cancel_url: cancel.toString(),
    expires_at: String(expiration),
  });

  return Object.freeze({ reservationId: reservation.id, createdAtEpochSeconds: now,
    expiresAtEpochSeconds: expiration, amountCents: quote.totalCents,
    idempotencyKey: `calendar-test-${reservation.id}`, body: body.toString() });
}

function assertTestKey(config: StripeTestCheckoutConfig): void {
  if (!/^sk_test_[A-Za-z0-9_]+$/.test(config.secretKey)) {
    throw new Error("A Stripe TEST secret key is required; live keys are forbidden.");
  }
}

function checkIntent(reservation: CalendarReservationSnapshot, intent: StripeTestCalendarIntent,
  config: StripeTestCheckoutConfig): void {
  if (!["HELD", "CHECKOUT_PENDING"].includes(reservation.status)) throw new Error("Reservation unavailable.");
  // Rebuild from FIRST-WRITE time, never the retry clock. Exact serialized
  // bytes, origin, amount, reference and key must match the durable intent.
  const expected = prepareStripeTestCalendarIntent({ ...reservation, status: "HELD" },
    config.siteOrigin, intent.createdAtEpochSeconds);
  for (const key of Object.keys(expected) as (keyof StripeTestCalendarIntent)[]) {
    if (intent[key] !== expected[key]) throw new Error("Checkout intent does not reconcile.");
  }
}

function currentTime(config: StripeTestCheckoutConfig): number {
  const now = config.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error("Invalid clock.");
  return now;
}

function checkedSession(payload: StripeCheckoutResponse, intent: StripeTestCalendarIntent,
  now: number, expectedId?: string): { id: string; url: string; expiresAtEpochSeconds: number } {
  if (typeof payload.id !== "string" || !/^cs_test_[A-Za-z0-9_]{3,248}$/.test(payload.id) ||
      (expectedId !== undefined && payload.id !== expectedId) ||
      typeof payload.url !== "string" || payload.mode !== "payment" ||
      payload.livemode !== false) {
    throw new Error("Stripe returned a non-TEST or invalid Checkout session.");
  }
  if (payload.amount_total !== intent.amountCents || payload.currency !== "usd" ||
      payload.client_reference_id !== intent.reservationId ||
      typeof payload.expires_at !== "number" ||
      !Number.isSafeInteger(payload.expires_at) ||
      payload.expires_at !== intent.expiresAtEpochSeconds || payload.expires_at <= now) {
    throw new Error("Stripe TEST session amount, reference or expiry did not reconcile.");
  }
  // A creation response must describe an open, unpaid session scoped to
  // this reservation. An idempotent replay may return a cached response;
  // authoritative recovery still needs a fresh Stripe/DB reconciliation.
  if (payload.status !== "open" || payload.payment_status !== "unpaid" ||
      !payload.metadata || typeof payload.metadata !== "object" ||
      (payload.metadata as Record<string, unknown>).reservation_id !== intent.reservationId) {
    throw new Error("Stripe TEST session is not a matching open/unpaid checkout.");
  }
  const checkoutUrl = new URL(payload.url);
  if (checkoutUrl.protocol !== "https:" || checkoutUrl.hostname !== "checkout.stripe.com" ||
      checkoutUrl.username || checkoutUrl.password || checkoutUrl.port ||
      checkoutUrl.pathname !== `/c/pay/${payload.id}`) {
    throw new Error("Stripe returned an untrusted Checkout URL.");
  }
  return { id: payload.id, url: checkoutUrl.toString(), expiresAtEpochSeconds: payload.expires_at };
}

/** Trusted transport only: no checkout URL leaves the create phase. Caller
 * must use the committed first-write intent, NOT request data, and record the
 * observed session durably. No POST after safe creation window; reconcile. */
async function postIntent(reservation: CalendarReservationSnapshot, intent: StripeTestCalendarIntent,
  config: StripeTestCheckoutConfig) {
  assertTestKey(config);
  checkIntent(reservation, intent, config);
  const now = currentTime(config);
  if (reservation.status !== "HELD" || now < intent.createdAtEpochSeconds ||
      now >= intent.expiresAtEpochSeconds - 1800) throw new Error("Checkout creation window closed; reconcile.");
  const response = await (config.request ?? fetch)("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST", headers: { Authorization: `Bearer ${config.secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": intent.idempotencyKey },
    body: intent.body, cache: "no-store", redirect: "error",
  });
  if (!response.ok) throw new Error(`Stripe TEST checkout could not start (HTTP ${response.status}).`);
  return checkedSession(await response.json() as StripeCheckoutResponse, intent, currentTime(config));
}

export async function createStripeTestCalendarSessionFromIntent(reservation: CalendarReservationSnapshot,
  intent: StripeTestCalendarIntent, config: StripeTestCheckoutConfig): Promise<{ id: string; expiresAtEpochSeconds: number }> {
  const result = await postIntent(reservation, intent, config);
  return { id: result.id, expiresAtEpochSeconds: result.expiresAtEpochSeconds };
}

/** The server must supply a freshly read, authoritatively attached exact
 * session and recheck donor capability before exposing this internal URL.
 * This function does not authorize a donor or prove a DB commit by itself. */
export async function retrieveAttachedStripeTestCalendarSession(reservation: CalendarReservationSnapshot,
  intent: StripeTestCalendarIntent, attachedSessionId: string, config: StripeTestCheckoutConfig) {
  assertTestKey(config);
  checkIntent(reservation, intent, config);
  if (reservation.status !== "CHECKOUT_PENDING" || !/^cs_test_[A-Za-z0-9_]{3,248}$/.test(attachedSessionId) ||
      currentTime(config) >= intent.expiresAtEpochSeconds) throw new Error("Attached checkout unavailable.");
  const response = await (config.request ?? fetch)("https://api.stripe.com/v1/checkout/sessions/" + encodeURIComponent(attachedSessionId), {
    method: "GET", headers: { Authorization: `Bearer ${config.secretKey}` }, cache: "no-store", redirect: "error",
  });
  if (!response.ok) throw new Error(`Stripe TEST checkout retrieval failed (HTTP ${response.status}).`);
  return checkedSession(await response.json() as StripeCheckoutResponse, intent, currentTime(config), attachedSessionId);
}

/** Legacy one-shot helper retained for existing tests/callers. NOT safe for
 * durable retry or new donor routes. Migrate callers to the two-phase API. */
export async function createStripeTestCalendarCheckout(reservation: CalendarReservationSnapshot,
  config: StripeTestCheckoutConfig): Promise<{ id: string; url: string; expiresAtEpochSeconds: number }> {
  assertTestKey(config);
  return postIntent(reservation, prepareStripeTestCalendarIntent(reservation, config.siteOrigin, currentTime(config)), config);
}
