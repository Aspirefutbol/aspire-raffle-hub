import { describe, expect, it, vi } from "vitest";
import {
  createStripeTestCalendarCheckout,
  prepareStripeTestCalendarIntent,
  createStripeTestCalendarSessionFromIntent,
  retrieveAttachedStripeTestCalendarSession,
  type CalendarReservationSnapshot,
} from "./stripe-test-checkout";

const TEST_NOW = 1_800_000_000;

const reservation: CalendarReservationSnapshot = {
  id: "d1a04e38-e473-40d0-a1a0-ffbcb686b15a",
  status: "HELD",
  days: [10],
  multiplier: 5,
  baseCents: 1000,
  additionalImpactCents: 4000,
  totalCents: 5000,
};

const stripeResult = {
  id: "cs_test_synthetic_only",
  url: "https://checkout.stripe.com/c/pay/cs_test_synthetic_only",
  mode: "payment",
  livemode: false,
  amount_total: 5000,
  currency: "usd",
  client_reference_id: reservation.id,
  expires_at: TEST_NOW + 45 * 60,
  status: "open",
  payment_status: "unpaid",
  metadata: { reservation_id: reservation.id },
};

function transport(payload: unknown = stripeResult, status = 200) {
  return vi.fn<typeof fetch>(async () =>
    new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } }));
}

describe("calendar Stripe TEST checkout handoff", () => {
  it("uses the authoritative calendar quote, TEST-only session and stable idempotency", async () => {
    const request = transport();
    const result = await createStripeTestCalendarCheckout(reservation, {
      secretKey: "sk_test_synthetic_placeholder",
      siteOrigin: "https://aspire-south-staging.example.test",
      nowEpochSeconds: TEST_NOW,
      request,
    });
    expect(result).toEqual({ id: stripeResult.id, url: stripeResult.url, expiresAtEpochSeconds: stripeResult.expires_at });
    const [requestUrl, options] = request.mock.calls[0]!;
    expect(requestUrl).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(options?.method).toBe("POST");
    expect(options?.redirect).toBe("error");
    expect(new Headers(options?.headers).get("Idempotency-Key")).toBe(
      `calendar-test-${reservation.id}`);
    const body = new URLSearchParams(options?.body as string);
    expect(body.get("line_items[0][price_data][unit_amount]")).toBe("5000");
    expect(body.get("payment_method_types[0]")).toBe("card");
    expect(body.get("line_items[0][price_data][currency]")).toBe("usd");
    expect(body.get("metadata[reservation_id]")).toBe(reservation.id);
    expect(body.get("success_url")).toBe(
      "https://aspire-south-staging.example.test/calendar/aspire-south?checkout=verifying");
    expect(body.get("expires_at")).toBe(String(TEST_NOW + 45 * 60));
  });

  it("rejects LIVE keys without making a request", async () => {
    const request = transport();
    await expect(createStripeTestCalendarCheckout(reservation, {
      secretKey: "sk_live_do_not_use",
      siteOrigin: "https://example.test",
      request,
    })).rejects.toThrow(/TEST secret key/);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects altered monetary snapshots or paid reservations", async () => {
    const request = transport();
    const config = { secretKey: "sk_test_fake", siteOrigin: "https://example.test", request };
    await expect(createStripeTestCalendarCheckout(
      { ...reservation, totalCents: 100 }, config,
    )).rejects.toThrow(/does not reconcile/);
    await expect(createStripeTestCalendarCheckout(
      { ...reservation, status: "PAID" }, config,
    )).rejects.toThrow(/Only a held reservation/);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects insecure return origins before contacting Stripe", async () => {
    const request = transport();
    await expect(createStripeTestCalendarCheckout(reservation, {
      secretKey: "sk_test_fake",
      siteOrigin: "http://example.test",
      request,
    })).rejects.toThrow(/trusted HTTPS/);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects non-test sessions and untrusted checkout redirects", async () => {
    const config = { secretKey: "sk_test_fake", siteOrigin: "https://example.test", nowEpochSeconds: TEST_NOW };
    await expect(createStripeTestCalendarCheckout(reservation, {
      ...config, request: transport({ ...stripeResult, livemode: true }),
    })).rejects.toThrow(/non-TEST/);
    await expect(createStripeTestCalendarCheckout(reservation, {
      ...config, request: transport({ ...stripeResult, url: "https://evil.example.test/phish" }),
    })).rejects.toThrow(/untrusted Checkout URL/);
  });

  it("rejects Checkout URLs for a different session, credentials, or port", async () => {
    const config = { secretKey: "sk_test_fake", siteOrigin: "https://example.test", nowEpochSeconds: TEST_NOW };
    for (const url of [
      "https://checkout.stripe.com/c/pay/cs_test_other",
      "https://checkout.stripe.com/c/pay/cs_live_synthetic",
      "https://checkout.stripe.com/elsewhere",
      "https://user:pass@checkout.stripe.com/c/pay/cs_test_synthetic_only",
      "https://checkout.stripe.com:444/c/pay/cs_test_synthetic_only",
    ]) {
      await expect(createStripeTestCalendarCheckout(reservation, {
        ...config, request: transport({ ...stripeResult, url }),
      })).rejects.toThrow(/untrusted Checkout URL/);
    }
  });

  it("preserves the opaque fragment of the exact matching TEST URL", async () => {
    const url = stripeResult.url + "#synthetic-fragment";
    const result = await createStripeTestCalendarCheckout(reservation, {
      secretKey: "sk_test_fake",
      siteOrigin: "https://example.test",
      nowEpochSeconds: TEST_NOW,
      request: transport({ ...stripeResult, url }),
    });
    expect(result.url).toBe(url);
  });

  it("rejects mismatched amounts, missing Stripe reference, or implausible expiry", async () => {
    const config = { secretKey: "sk_test_fake", siteOrigin: "https://example.test", nowEpochSeconds: TEST_NOW };
    for (const corrupt of [
      { amount_total: 1 },
      { currency: "eur" },
      { client_reference_id: "a-different-reservation" },
      { expires_at: TEST_NOW + 60 },
      // A plausible Stripe lifetime still must match this exact request.
      { expires_at: TEST_NOW + 30 * 60 },
      { expires_at: TEST_NOW + 60 * 60 },
      { expires_at: TEST_NOW + 45 * 60 + 1 },
      { expires_at: TEST_NOW + 25 * 60 * 60 },
    ]) {
      await expect(createStripeTestCalendarCheckout(reservation, {
        ...config, request: transport({ ...stripeResult, ...corrupt }),
      })).rejects.toThrow(/did not reconcile/);
    }
  });

  it("rejects terminal, paid, unknown or wrongly scoped checkout creation responses", async () => {
    const config = { secretKey: "sk_test_fake", siteOrigin: "https://example.test", nowEpochSeconds: TEST_NOW };
    for (const corrupt of [
      { status: "expired" },
      { status: "complete" },
      { status: undefined },
      { payment_status: "paid" },
      { payment_status: "no_payment_required" },
      { payment_status: undefined },
      { metadata: undefined },
      { metadata: { reservation_id: "different-reservation" } },
    ]) {
      await expect(createStripeTestCalendarCheckout(reservation, {
        ...config, request: transport({ ...stripeResult, ...corrupt }),
      })).rejects.toThrow(/matching open\/unpaid checkout/);
    }
  });

  it("does not expose Stripe error response bodies or secrets", async () => {
    await expect(createStripeTestCalendarCheckout(reservation, {
      secretKey: "sk_test_fake",
      siteOrigin: "https://example.test",
      request: transport({ error: { message: "INTERNAL_SECRET" } }, 400),
    })).rejects.toThrow("Stripe TEST checkout could not start (HTTP 400).");
  });
});

describe("calendar TEST immutable checkout transport", () => {
  const siteOrigin = "https://aspire-south-staging.example.test";
  const config = { secretKey: "sk_test_fake", siteOrigin, nowEpochSeconds: TEST_NOW };
  const intent = prepareStripeTestCalendarIntent(reservation, siteOrigin, TEST_NOW);
  const attached: CalendarReservationSnapshot = { ...reservation, status: "CHECKOUT_PENDING" };

  it("retries with identical committed bytes and does not expose URL during create", async () => {
    const request = transport();
    const expected = { id: stripeResult.id, expiresAtEpochSeconds: stripeResult.expires_at };
    expect(await createStripeTestCalendarSessionFromIntent(reservation, intent, { ...config, request })).toEqual(expected);
    expect(await createStripeTestCalendarSessionFromIntent(reservation, intent, { ...config, request, nowEpochSeconds: TEST_NOW + 120 })).toEqual(expected);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]![1]?.body).toBe(intent.body);
    expect(request.mock.calls[1]![1]?.body).toBe(intent.body);
    for (const [, options] of request.mock.calls) {
      expect(new Headers(options?.headers).get("Idempotency-Key")).toBe(intent.idempotencyKey);
      expect(options?.redirect).toBe("error");
    }
  });

  it("rejects duplicate days, altered intent, and elapsed creation window before any request", async () => {
    const request = transport();
    expect(() => prepareStripeTestCalendarIntent({ ...reservation, days: [10, 10] }, siteOrigin, TEST_NOW)).toThrow(/Duplicate/);
    await expect(createStripeTestCalendarSessionFromIntent(reservation, { ...intent, body: intent.body + "&extra=1" }, { ...config, request })).rejects.toThrow(/intent does not reconcile/);
    await expect(createStripeTestCalendarSessionFromIntent(reservation, intent, { ...config, request, nowEpochSeconds: TEST_NOW + 900 })).rejects.toThrow(/window closed/);
    await expect(createStripeTestCalendarSessionFromIntent(reservation, intent, { ...config, request, nowEpochSeconds: TEST_NOW - 1 })).rejects.toThrow(/window closed/);
    expect(request).not.toHaveBeenCalled();
  });

  it("retrieves only the exact attached TEST session with a fresh GET", async () => {
    const request = transport();
    const result = await retrieveAttachedStripeTestCalendarSession(attached, intent, stripeResult.id, { ...config, request });
    expect(result).toEqual({ id: stripeResult.id, url: stripeResult.url, expiresAtEpochSeconds: stripeResult.expires_at });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0]).toBe("https://api.stripe.com/v1/checkout/sessions/" + stripeResult.id);
    expect(request.mock.calls[0]![1]?.method).toBe("GET");
    expect(request.mock.calls[0]![1]?.redirect).toBe("error");
    expect(request.mock.calls[0]![1]?.cache).toBe("no-store");
  });

  it("rejects uncommitted, expired, non-TEST or mismatched attachments", async () => {
    const request = transport();
    await expect(retrieveAttachedStripeTestCalendarSession(reservation, intent, stripeResult.id, { ...config, request })).rejects.toThrow(/unavailable/);
    await expect(retrieveAttachedStripeTestCalendarSession(attached, intent, stripeResult.id, { ...config, request, nowEpochSeconds: intent.expiresAtEpochSeconds })).rejects.toThrow(/unavailable/);
    await expect(retrieveAttachedStripeTestCalendarSession(attached, intent, "cs_live_invalid", { ...config, request })).rejects.toThrow(/unavailable/);
    expect(request).not.toHaveBeenCalled();
    await expect(retrieveAttachedStripeTestCalendarSession(attached, intent, stripeResult.id, {
      ...config, request: transport({ ...stripeResult, id: "cs_test_other", url: "https://checkout.stripe.com/c/pay/cs_test_other" }),
    })).rejects.toThrow(/invalid Checkout session/);
    await expect(retrieveAttachedStripeTestCalendarSession(attached, intent, stripeResult.id, {
      ...config, request: transport({ ...stripeResult, payment_status: "paid" }),
    })).rejects.toThrow(/matching open\/unpaid checkout/);
  });
});
