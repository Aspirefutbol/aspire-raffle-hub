import { describe, expect, it, vi } from "vitest";
import {
  expireOrphanedCalendarTestSession,
  startAttachedStripeTestCalendarCheckout,
} from "./stripe-test-orphan";
import type { CalendarReservationSnapshot } from "./stripe-test-checkout";

const NOW = 1_800_000_000;
const reservation: CalendarReservationSnapshot = {
  id: "d1a04e38-e473-40d0-a1a0-ffbcb686b15a",
  status: "HELD",
  days: [10],
  multiplier: 3,
  baseCents: 1000,
  additionalImpactCents: 2000,
  totalCents: 3000,
};
const checkout = {
  id: "cs_test_synthetic_orphan_123",
  url: "https://checkout.stripe.com/c/pay/cs_test_synthetic_orphan_123",
  mode: "payment",
  livemode: false,
  amount_total: 3000,
  currency: "usd",
  client_reference_id: reservation.id,
  expires_at: NOW + 45 * 60,
  status: "open",
  payment_status: "unpaid",
  metadata: { reservation_id: reservation.id },
};
const expired = {
  id: checkout.id,
  livemode: false,
  mode: "payment",
  status: "expired",
  payment_status: "unpaid",
  client_reference_id: reservation.id,
  metadata: { reservation_id: reservation.id },
};

function response(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const config = {
  secretKey: "sk_test_synthetic_only",
  siteOrigin: "https://aspire-south.example.test",
  nowEpochSeconds: NOW,
};

describe("Stripe TEST calendar attachment and orphan recovery", () => {
  it("only returns a donor checkout URL after a matching private attachment", async () => {
    const request = vi.fn<typeof fetch>(async () => response(checkout));
    const attach = vi.fn(async () => ({
      id: reservation.id,
      status: "CHECKOUT_PENDING" as const,
      checkout_session_id: checkout.id,
    }));
    const result = await startAttachedStripeTestCalendarCheckout(
      reservation, { ...config, request }, attach,
    );
    expect(result.id).toBe(checkout.id);
    expect(result.url).toBe(checkout.url);
    expect(attach).toHaveBeenCalledWith(
      reservation.id, checkout.id, new Date(checkout.expires_at * 1000).toISOString(),
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("never attaches or returns a URL from a terminal or mismatched creation response", async () => {
    for (const change of [
      { status: "expired" },
      { status: "complete", payment_status: "paid" },
      { metadata: { reservation_id: "different-reservation" } },
    ]) {
      const request = vi.fn<typeof fetch>(async () => response({ ...checkout, ...change }));
      const attach = vi.fn(async () => ({
        id: reservation.id,
        status: "CHECKOUT_PENDING" as const,
        checkout_session_id: checkout.id,
      }));
      await expect(startAttachedStripeTestCalendarCheckout(
        reservation, { ...config, request }, attach,
      )).rejects.toThrow(/matching open\/unpaid checkout/);
      expect(attach).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(1);
    }
  });

  it("never expires a possibly committed session after a lost database response", async () => {
    const request = vi.fn<typeof fetch>(async (url) =>
      response(String(url).endsWith("/expire") ? expired : checkout));
    // The database may have committed before the response was lost.
    const attach = vi.fn(async () => { throw new Error("CONNECTION_LOST_AFTER_COMMIT"); });
    await expect(startAttachedStripeTestCalendarCheckout(
      reservation, { ...config, request }, attach,
    )).rejects.toThrow(/reconcile authoritative reservation state/);
    expect(attach).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledTimes(1);
    expect(String(request.mock.calls[0]?.[0])).toBe("https://api.stripe.com/v1/checkout/sessions");
  });

  it("fails closed on a mismatched attachment without expiring or returning checkout URL", async () => {
    const request = vi.fn<typeof fetch>(async (url) =>
      response(String(url).endsWith("/expire") ? expired : checkout));
    await expect(startAttachedStripeTestCalendarCheckout(
      reservation, { ...config, request },
      async () => ({
        id: reservation.id,
        checkout_session_id: "cs_test_wrong_session",
        status: "CHECKOUT_PENDING",
      }),
    )).rejects.toThrow(/reconcile authoritative reservation state/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("checks Stripe ownership before expiry and confirms the terminal response", async () => {
    const request = vi.fn<typeof fetch>(async (_url, options) =>
      response(options?.method === "GET" ? { ...expired, status: "open" } : expired));
    await expireOrphanedCalendarTestSession(
      checkout.id, reservation.id, { secretKey: config.secretKey, request },
    );
    expect(request.mock.calls.map(([, options]) => options?.method)).toEqual(["GET", "POST"]);
    expect(String(request.mock.calls[1]?.[0])).toMatch(/\/expire$/);
  });

  it("acknowledges a matching terminal unpaid session without another expiry POST", async () => {
    const request = vi.fn<typeof fetch>(async () => response(expired));
    await expireOrphanedCalendarTestSession(
      checkout.id, reservation.id, { secretKey: config.secretKey, request },
    );
    expect(request.mock.calls.map(([, options]) => options?.method)).toEqual(["GET"]);
  });

  it("requires manual review if separately established orphan expiry fails", async () => {
    const request = vi.fn<typeof fetch>(async (_url, options) =>
      options?.method === "GET"
        ? response({ ...expired, status: "open" })
        : response({ error: { message: "NEVER_LOG_THIS" } }, 409));
    await expect(expireOrphanedCalendarTestSession(
      checkout.id, reservation.id, { secretKey: config.secretKey, request },
    )).rejects.toThrow(/orphan expiry failed \(HTTP 409\)/);
    expect(request.mock.calls.map(([, options]) => options?.method)).toEqual(["GET", "POST"]);
  });

  it("does not POST expiry for paid, LIVE, unrelated or mismatched Stripe sessions", async () => {
    for (const change of [
      { status: "complete", payment_status: "paid" },
      { livemode: true },
      { id: "cs_test_other" },
      { client_reference_id: "different-reservation" },
      { metadata: { reservation_id: "different-reservation" } },
    ]) {
      const request = vi.fn<typeof fetch>(async () => response({ ...expired, status: "open", ...change }));
      await expect(expireOrphanedCalendarTestSession(
        checkout.id, reservation.id, { secretKey: config.secretKey, request },
      )).rejects.toThrow(/matching unpaid TEST orphan before expiry/);
      expect(request.mock.calls.map(([, options]) => options?.method)).toEqual(["GET"]);
    }
  });

  it("does not POST expiry when retrieval fails or a session is complete", async () => {
    for (const payload of [
      response({ error: { message: "NEVER_LOG_THIS" } }, 409),
      response({ ...expired, status: "complete" }),
    ]) {
      const request = vi.fn<typeof fetch>(async () => payload);
      await expect(expireOrphanedCalendarTestSession(
        checkout.id, reservation.id, { secretKey: config.secretKey, request },
      )).rejects.toThrow(/retrieval failed|not open or terminally expired/);
      expect(request.mock.calls.map(([, options]) => options?.method)).toEqual(["GET"]);
    }
  });

  it("rejects a mismatched response even after a matching open preflight", async () => {
    const request = vi.fn<typeof fetch>(async (_url, options) =>
      response(options?.method === "GET"
        ? { ...expired, status: "open" }
        : { ...expired, payment_status: "paid" }));
    await expect(expireOrphanedCalendarTestSession(
      checkout.id, reservation.id, { secretKey: config.secretKey, request },
    )).rejects.toThrow(/matching expired\/unpaid/);
    expect(request.mock.calls.map(([, options]) => options?.method)).toEqual(["GET", "POST"]);
  });

  it("rejects LIVE keys and invalid identifiers before any Stripe request", async () => {
    const request = vi.fn<typeof fetch>(async () => response(expired));
    await expect(expireOrphanedCalendarTestSession(
      checkout.id, reservation.id, { secretKey: "sk_live_forbidden", request },
    )).rejects.toThrow(/TEST key/);
    await expect(expireOrphanedCalendarTestSession(
      "cs_live_forbidden", reservation.id, { secretKey: config.secretKey, request },
    )).rejects.toThrow(/Invalid/);
    expect(request).not.toHaveBeenCalled();
  });
});
